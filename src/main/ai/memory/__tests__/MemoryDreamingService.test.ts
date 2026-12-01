import '@data/services/AgentSessionMessageService'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rmdir, unlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { insertAgentSessionMessages, setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { agentTable } from '@data/db/schemas/agent'
import { agentChannelSessionTable, agentChannelTable } from '@data/db/schemas/agentChannel'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { appStateTable } from '@data/db/schemas/appState'
import { assistantTable } from '@data/db/schemas/assistant'
import { messageTable } from '@data/db/schemas/message'
import { topicTable } from '@data/db/schemas/topic'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { agentService } from '@data/services/AgentService'
import { ensureAgentSessionRootTx } from '@data/services/agentSessionMessageTree'
import { agentSessionService } from '@data/services/AgentSessionService'
import { assistantDataService } from '@data/services/AssistantService'
import { topicService } from '@data/services/TopicService'
import { loggerService } from '@logger'
import type { AgentSessionTurnTerminalEvent } from '@main/ai/agentSession/AgentSessionRuntimeService'
import type { AiService } from '@main/ai/AiService'
import type { ConversationCompletedEvent } from '@main/ai/streamManager'
import type { JobContext } from '@main/core/job/types'
import { BaseService, Emitter } from '@main/core/lifecycle'
import { DEFAULT_ASSISTANT_SETTINGS } from '@shared/data/types/assistant'

import { MemoryDreamingService } from '../MemoryDreamingService'
import { needsDreaming, observeMemory, readDreamingState, writeDreamingState } from '../memoryDreamingState'
import { parseMemoryEntries, serializeMemoryEntries } from '../memoryEntries'
import { extractContextCandidates, readExtractionRange } from '../memoryExtraction'
import * as extractionState from '../memoryExtractionState'
import { readExtractionState, nextExtractionDaily, writeExtractionState } from '../memoryExtractionState'
import * as memoryFiles from '../memoryFiles'
import { MemoryService, type MemorySession } from '../MemoryService'
import { MemoryStore } from '../MemoryStore'

describe('memory organization lifecycle and commit fences', () => {
  const dbh = setupTestDatabase()
  const scope = { kind: 'shared' } as const
  const approve = async () => () => undefined
  const generate = vi.fn<
    (input: Parameters<AiService['generateText']>[0]) => Promise<{ text: string; finishReason: string }>
  >(async () => ({
    text: '{"writes":[],"deletes":[]}',
    finishReason: 'stop'
  }))
  const busy = vi.fn(() => false)
  let fixture: string
  let memory: MemoryService
  let dreaming: MemoryDreamingService
  let session: MemorySession
  let chats: Emitter<ConversationCompletedEvent>
  let agentTurns: Emitter<AgentSessionTurnTerminalEvent>

  async function removeFixture(directory: string): Promise<void> {
    if (directory !== fixture && !directory.startsWith(`${fixture}${path.sep}`)) throw new Error('Outside fixture')
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const target = path.join(directory, entry.name)
      if (entry.isDirectory() && !entry.isSymbolicLink()) await removeFixture(target)
      else await unlink(target)
    }
    await rmdir(directory)
  }

  const job = (): JobContext<Record<string, never>> => ({
    jobId: 'memory-test',
    input: {},
    attempt: 1,
    parentId: null,
    metadata: {},
    signal: new AbortController().signal,
    patchMetadata: async () => undefined,
    reportProgress: () => undefined,
    logger: loggerService.withContext('MemoryDreamingTest')
  })

  beforeEach(async () => {
    BaseService.resetInstances()
    MockMainPreferenceServiceUtils.resetMocks()
    MockMainPreferenceServiceUtils.setPreferenceValue('chat.default_model_id', 'fixture::gpt-4o')
    generate.mockReset().mockResolvedValue({ text: '{"writes":[],"deletes":[]}', finishReason: 'stop' })
    busy.mockReset().mockReturnValue(false)
    chats = new Emitter()
    agentTurns = new Emitter()
    fixture = await mkdtemp(path.join(os.tmpdir(), 'cherry-memory-dreaming-'))
    vi.spyOn(application, 'getPath').mockImplementation((key, name) => path.join(fixture, key, name ?? ''))
    dbh.db
      .insert(userProviderTable)
      .values({ providerId: 'fixture', name: 'Fixture', orderKey: 'a0', isEnabled: true })
      .run()
    dbh.db
      .insert(userModelTable)
      .values({
        id: 'fixture::gpt-4o',
        providerId: 'fixture',
        modelId: 'gpt-4o',
        name: 'Fixture',
        capabilities: [],
        supportsStreaming: true,
        contextWindow: 128000,
        maxInputTokens: 100000,
        maxOutputTokens: 32000,
        orderKey: 'a0'
      })
      .run()
    memory = new MemoryService()
    dreaming = new MemoryDreamingService()
    MockApplicationUtils.setService('MemoryService', memory)
    MockApplicationUtils.setService('AiService', { generateText: generate })
    MockApplicationUtils.setService('AgentSessionRuntimeService', {
      hasBusySessions: busy,
      onTurnTerminal: agentTurns.event
    })
    MockApplicationUtils.setService('AiStreamManager', {
      listActiveWork: () => [],
      onMemoryResponsesCompleted: chats.event
    })
    await memory._doInit()
    await dreaming._doInit()
    session = memory.open({ scope, assertAuthorized: () => undefined })
  })

  afterEach(async () => {
    await dreaming._doStop()
    session.dispose()
    await memory._doStop()
    chats.dispose()
    agentTurns.dispose()
    MockApplicationUtils.resetServices()
    vi.restoreAllMocks()
    await removeFixture(fixture)
  })

  function advanceToOrganizationDeadline() {
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 7 * 24 * 60 * 60_000)
  }

  async function save(content: string, target = 'MEMORY.md') {
    const read = await session.read(target)
    return session.commit([{ kind: 'write', receipt: read.receipt, content }], approve)
  }

  it.each(['model', 'commit'] as const)(
    'refunds the second automatic attempt if the app quits during %s before writing',
    async (phase) => {
      for (let i = 0; i < 10; i++) await save('Fact ' + i)
      generate.mockRejectedValueOnce(new Error('model unavailable'))
      await expect(dreaming.execute(job())).rejects.toThrow()
      const previous = readDreamingState(scope).files['MEMORY.md']
      expect(previous.attempts).toBe(1)
      vi.spyOn(Date, 'now').mockReturnValue(previous.retryAt + 1)
      const app = application as { isQuitting: boolean }
      generate.mockImplementationOnce(async () => {
        if (phase === 'model') app.isQuitting = true
        else {
          const commit = MemoryStore.prototype.commit
          vi.spyOn(MemoryStore.prototype, 'commit').mockImplementationOnce(function (this: MemoryStore, ...params) {
            const read = memoryFiles.readMemoryBytes
            vi.spyOn(memoryFiles, 'readMemoryBytes').mockImplementationOnce(async (...args) => {
              app.isQuitting = true
              return read(...args)
            })
            return commit.apply(this, params)
          })
        }
        return { text: '{"writes":[],"deletes":[]}', finishReason: 'stop' }
      })
      try {
        await expect(dreaming.execute(job())).rejects.toMatchObject({ name: 'AbortError' })
        expect(readDreamingState(scope).files['MEMORY.md']).toMatchObject({
          attempts: 1,
          revision: previous.revision,
          observedHash: previous.observedHash
        })
      } finally {
        app.isQuitting = false
      }
      await dreaming._doStop()
      BaseService.resetInstances()
      dreaming = new MemoryDreamingService()
      await dreaming._doInit()
      vi.spyOn(Date, 'now').mockReturnValue(readDreamingState(scope).files['MEMORY.md'].retryAt + 1)
      generate.mockResolvedValueOnce({ text: '{"writes":[],"deletes":[]}', finishReason: 'stop' })
      await expect(dreaming.execute(job())).resolves.toMatchObject({ checked: 1 })
      expect(readDreamingState(scope).files['MEMORY.md'].processedHash).toBe(previous.observedHash)
    }
  )

  it('organizes new facts after Clear without exposing or removing the clear marker', async () => {
    await save('Forgotten preference')
    await session.clear((await session.previewClear()).token, approve)
    await save('New preference')
    advanceToOrganizationDeadline()
    generate.mockImplementationOnce(async (input) => {
      const { files } = JSON.parse(input.prompt!)
      expect(files[0].content.trim()).toBe('New preference')
      return {
        text: JSON.stringify({ writes: [{ path: 'MEMORY.md', content: 'Organized preference' }], deletes: [] }),
        finishReason: 'stop'
      }
    })
    expect(await dreaming.execute(job())).toMatchObject({ checked: 1, changed: 1 })
    expect((await session.read('MEMORY.md')).content?.trim()).toBe('Organized preference')
    const bytes = await readFile(application.getPath('feature.memory.data', 'MEMORY.md'), 'utf8')
    expect(bytes).toContain('forgotten')
    expect(bytes).not.toContain('Forgotten preference')
  })

  it('keeps organization eligible for a bounded retry after a model timeout', async () => {
    await save('A durable fact')
    advanceToOrganizationDeadline()
    const controller = new AbortController()
    generate.mockImplementationOnce(async () => {
      controller.abort(Object.assign(new Error('Job timed out'), { name: 'JobHandlerTimeoutError' }))
      throw controller.signal.reason
    })
    await expect(dreaming.execute({ ...job(), signal: controller.signal })).rejects.toMatchObject({
      reason: 'unavailable'
    })
    expect(readDreamingState(scope)).toMatchObject({
      cancelled: false,
      files: { 'MEMORY.md': { attempts: 1 } },
      lastResult: { outcome: 'failed' }
    })
  })

  it.each([false, true])('preserves correction history when organization removes metadata: %s', async (remove) => {
    const duplicate = '- "Reply to me in Chinese."\n'
    await save('- "Old address"\n- "Reply in Chinese."\n' + duplicate)
    const extraction = memory.open({ scope, assertAuthorized: () => undefined }, 'extraction')
    const read = await extraction.read('MEMORY.md')
    const proposal = await extraction.prepareRevisions(read.receipt, [
      {
        quote: 'Old address',
        text: 'New address',
        reason: 'corrected',
        recordedAt: '2026-11-17T10:00:00.000Z',
        sources: [{ kind: 'chat', conversationId: 't', messageId: 'm', sourceVersion: 'v' }]
      }
    ])
    await extraction.commit([proposal], approve)
    extraction.dispose()
    advanceToOrganizationDeadline()
    generate.mockImplementationOnce(async (input) => {
      expect(input.callOverrides?.maxOutputTokens).toBe(2048)
      const file = JSON.parse(input.prompt!).files[0]
      return {
        text: JSON.stringify({
          writes: [{ path: file.path, content: remove ? '- "Old address"\n' : file.content.replace(duplicate, '') }],
          deletes: []
        }),
        finishReason: 'stop'
      }
    })
    if (remove) await expect(dreaming.execute(job())).rejects.toMatchObject({ reason: 'conflict' })
    else await expect(dreaming.execute(job())).resolves.toMatchObject({ changed: 1 })
    const active = (await session.read('MEMORY.md')).content
    expect(active).toContain('New address')
    expect(active?.match(/Chinese/g)).toHaveLength(remove ? 2 : 1)
    expect((await session.read('MEMORY.md')).content).not.toContain('Old address')
    expect(await session.revisions()).toHaveLength(1)
  })

  it('resumes automatic organization after repeated foreground interruptions', async () => {
    let now = Date.now()
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    for (let i = 0; i < 10; i++) await save(`Fact ${i}`)
    for (let i = 0; i < 3; i++) {
      generate.mockImplementationOnce(async () => {
        busy.mockReturnValue(true)
        return { text: '{"writes":[],"deletes":[]}', finishReason: 'stop' }
      })
      await expect(dreaming.execute(job())).rejects.toMatchObject({ name: 'AbortError' })
      const state = readDreamingState(scope)
      expect(state.files['MEMORY.md']).toMatchObject({ attempts: 0, retryAt: now + 60_000 })
      busy.mockReturnValue(false)
      now += 60_000
    }
    await expect(dreaming.execute(job())).resolves.toMatchObject({ checked: 1 })
    expect(readDreamingState(scope).files['MEMORY.md'].pendingSince).toBeUndefined()
  })

  it('preserves concurrent file progress when foreground work interrupts organization', async () => {
    await save('Old fact')
    advanceToOrganizationDeadline()
    generate.mockImplementationOnce(async () => {
      busy.mockReturnValue(true)
      await new Promise((resolve) => setTimeout(resolve, 600))
      await save('New fact')
      return { text: '{"writes":[],"deletes":[]}', finishReason: 'stop' }
    })
    await expect(dreaming.execute(job())).rejects.toMatchObject({ name: 'AbortError' })
    expect(readDreamingState(scope).files['MEMORY.md']).toMatchObject({
      observedHash: memoryFiles.memoryHash(Buffer.from('New fact')),
      attempts: 0,
      retryAt: 0
    })
    expect((await session.read('MEMORY.md')).content).toBe('New fact')
  })

  it('processes smaller due topics past an unfit topic and retries the blocked file only after it changes', async () => {
    dbh.db.update(userModelTable).set({ maxOutputTokens: 4096 }).run()
    await save('Entry that is not due')
    const large = '.memories/a-large.md'
    const small = '.memories/b-small.md'
    for (let index = 0; index < 10; index++) {
      await save(`Large ${index}: ${'reason '.repeat(3000)}`, large)
      await save(`Small ${index}`, small)
    }
    const original = (await session.read(large)).content
    await expect(dreaming.execute(job())).resolves.toMatchObject({ checked: 2 })
    const state = readDreamingState(scope)
    expect(state.files[small]).toMatchObject({ changes: 0, processedHash: (await session.read(small)).hash })
    expect(state.files[large]).toMatchObject({ changes: 10, attempts: 2, reason: 'budget' })
    expect(state.files[large].processedHash).toBeUndefined()
    expect((await session.read(large)).content).toBe(original)
    await dreaming.execute(job())
    await dreaming.execute(job())
    expect(generate).toHaveBeenCalledTimes(1)
    await save('Now the large topic fits', large)
    await expect(dreaming.execute(job())).resolves.toMatchObject({ checked: 3 })
    expect(readDreamingState(scope).files[large]).toMatchObject({
      changes: 0,
      processedHash: (await session.read(large)).hash
    })
    expect(generate).toHaveBeenCalledTimes(2)
  })

  it('defers a topic that fits alone to the next batch without exhausting its attempts', async () => {
    dbh.db.update(userModelTable).set({ maxOutputTokens: 4096 }).run()
    await save('Entry')
    const topics = ['.memories/a.md', '.memories/b.md']
    for (let index = 0; index < 10; index++)
      for (const target of topics) await save(`${index} ${'reason '.repeat(1000)}`, target)
    await expect(dreaming.execute(job())).resolves.toMatchObject({ checked: 2 })
    expect(readDreamingState(scope).files[topics[1]]).toMatchObject({ changes: 10, attempts: 0 })
    await expect(dreaming.execute(job())).resolves.toMatchObject({ checked: 2 })
    for (const target of topics)
      expect(readDreamingState(scope).files[target]).toMatchObject({
        changes: 0,
        processedHash: (await session.read(target)).hash
      })
  })

  it('honors the required entry retry budget while other topics remain due', async () => {
    dbh.db.update(userModelTable).set({ maxOutputTokens: 4096 }).run()
    await save('Entry')
    const topics = ['.memories/a.md', '.memories/b.md', '.memories/c.md']
    for (const target of topics) await save('reason '.repeat(1000), target)
    advanceToOrganizationDeadline()
    const start = Date.now()
    generate.mockRejectedValue(new Error('Model unavailable'))
    await expect(dreaming.execute(job())).rejects.toThrow()
    vi.mocked(Date.now).mockReturnValue(start + 60_000)
    await dreaming.execute(job())
    expect(generate).toHaveBeenCalledTimes(1)
    vi.mocked(Date.now).mockReturnValue(start + 600_000)
    await expect(dreaming.execute(job())).rejects.toThrow()
    vi.mocked(Date.now).mockReturnValue(start + 1_200_000)
    await dreaming.execute(job())
    expect(generate).toHaveBeenCalledTimes(2)
    const { files } = readDreamingState(scope)
    expect(files['MEMORY.md'].attempts).toBe(2)
    for (const target of topics) expect(files[target].pendingSince).toBeDefined()
  })

  it('keeps an unfit required entry intact and blocks repeated preflight on unchanged content', async () => {
    dbh.db.update(userModelTable).set({ maxOutputTokens: 4096 }).run()
    const original = 'reason '.repeat(3000)
    await save(original)
    advanceToOrganizationDeadline()
    await expect(dreaming.execute(job())).rejects.toMatchObject({ reason: 'budget' })
    expect(readDreamingState(scope).files['MEMORY.md']).toMatchObject({ attempts: 2, reason: 'budget' })
    await expect(dreaming.execute(job())).resolves.toMatchObject({ deferred: true })
    expect(generate).not.toHaveBeenCalled()
    expect((await session.read('MEMORY.md')).content).toBe(original)
  })

  async function flushExtraction() {
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 24 * 60 * 60_000)
    return dreaming.execute(job())
  }

  function conversation(
    enabled = true,
    text = 'Please remember: I prefer concise answers.',
    answer = 'Assistant-only unsupported claim'
  ) {
    const assistantId = randomUUID()
    const topicId = randomUUID()
    dbh.db
      .insert(assistantTable)
      .values({
        id: assistantId,
        name: 'Memory assistant',
        emoji: '',
        orderKey: 'a0',
        settings: { ...DEFAULT_ASSISTANT_SETTINGS, enableSharedMemory: enabled }
      })
      .run()
    dbh.db.insert(topicTable).values({ id: topicId, assistantId, orderKey: 'a0' }).run()
    const [root] = dbh.db
      .insert(messageTable)
      .values({ topicId, role: 'root', data: { parts: [] }, status: 'success', parentId: null })
      .returning()
      .all()
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 100)
    const [user] = dbh.db
      .insert(messageTable)
      .values({
        topicId,
        parentId: root.id,
        role: 'user',
        status: 'success',
        data: { parts: [{ type: 'text', text }] }
      })
      .returning()
      .all()
    const [response] = dbh.db
      .insert(messageTable)
      .values({
        topicId,
        parentId: user.id,
        role: 'assistant',
        status: 'success',
        data: { parts: [{ type: 'text', text: answer }] },
        messageSnapshot: {
          id: assistantId,
          name: 'Memory assistant',
          model: { id: 'gpt-4o', name: 'Fixture', provider: 'fixture' }
        }
      })
      .returning()
      .all()
    dreaming.authorizeSubmission('assistant', topicId, assistantId)?.(user.id, user.data.parts ?? [])
    const emit = () =>
      chats.fire({ topicId, turnId: response.id, completedAt: Date.now(), memoryResponseIds: [response.id] })
    return { assistantId, topicId, user, response, emit }
  }

  function previewFixture(
    first = '这台 Windows 机器缺少 ATL，系统语音组件编译不了。',
    next = '以后本机默认跳过这个组件的编译，其他构建照常。',
    answer?: string
  ) {
    const chat = conversation(true, first, answer)
    const [user] = dbh.db
      .insert(messageTable)
      .values({
        topicId: chat.topicId,
        parentId: chat.response.id,
        role: 'user',
        status: 'success',
        data: { parts: [{ type: 'text', text: next }] }
      })
      .returning()
      .all()
    const [response] = dbh.db
      .insert(messageTable)
      .values({
        topicId: chat.topicId,
        parentId: user.id,
        role: 'assistant',
        status: 'success',
        data: { parts: [] },
        messageSnapshot: chat.response.messageSnapshot
      })
      .returning()
      .all()
    dreaming.authorizeSubmission('assistant', chat.topicId, chat.assistantId)?.(user.id, user.data.parts ?? [])
    const admit = () => {
      chat.emit()
      chats.fire({
        topicId: chat.topicId,
        turnId: response.id,
        completedAt: Date.now(),
        memoryResponseIds: [response.id]
      })
    }
    return {
      admit,
      chat,
      range: {
        source: { kind: 'assistant' as const, topicId: chat.topicId, responseId: response.id },
        fromMessageId: chat.user.id
      }
    }
  }

  function candidateReply(input: Parameters<AiService['generateText']>[0]) {
    const prompt = JSON.parse(input.prompt!)
    return {
      outcome: 'candidates',
      reason: 'Explicit reusable local constraint',
      candidates: [
        {
          text: '在这台 Windows 机器上，因缺少 ATL，默认跳过系统语音组件编译；其他构建照常。',
          subject: '当前机器',
          scope: 'project',
          kind: 'constraint',
          conditions: '仅本机；其他构建照常',
          time: '',
          usefulness: '避免重复尝试无法编译的组件',
          action: 'add',
          reason: '明确长期约束',
          evidence: prompt.messages
            .filter((message: { role: string }) => message.role === 'user')
            .map((message: { id: string; text: string }) => ({
              messageId: message.id,
              quote: message.text
            })),
          existing: []
        }
      ]
    }
  }

  function automaticReply(candidates = [{ kind: 'preference', quote: 'I prefer concise answers.' }]) {
    const input = generate.mock.calls.at(-1)![0]
    const messages = JSON.parse(input.prompt!).messages as { id: string; role: string; text: string }[]
    return JSON.stringify({
      outcome: candidates.length ? 'candidates' : 'no_eligible',
      reason: 'Fixture evidence',
      candidates: candidates.map(({ kind, quote }) => ({
        text: quote,
        subject: 'user',
        scope: ['project', 'customer', 'uncertain'].includes(kind) ? kind : 'personal',
        kind: ['project', 'customer'].includes(kind) ? 'personal_fact' : kind,
        conditions: '',
        time: '',
        usefulness: 'Personalize future assistance',
        action: 'add',
        reason: 'Explicit user evidence',
        evidence: [
          {
            messageId:
              messages.find((message) => message.role === 'user' && message.text.includes(quote))?.id ?? 'invalid',
            quote
          }
        ],
        existing: []
      }))
    })
  }

  function batchConversation(count: number, text = 'I prefer concise answers.') {
    MockMainPreferenceServiceUtils.setPreferenceValue('feature.memory.dreaming.enabled', false)
    const chat = conversation(true, text)
    const users = [chat.user.id]
    let parentId = chat.response.id
    dbh.db.update(topicTable).set({ activeNodeId: parentId }).where(eq(topicTable.id, chat.topicId)).run()
    chat.emit()
    const append = (n: number, status: 'success' | 'paused' = 'success') => {
      for (let i = 0; i < n; i++) {
        vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 100)
        const [user] = dbh.db
          .insert(messageTable)
          .values({
            topicId: chat.topicId,
            parentId,
            role: 'user',
            status: 'success',
            data: { parts: [{ type: 'text', text }] }
          })
          .returning()
          .all()
        const [response] = dbh.db
          .insert(messageTable)
          .values({
            topicId: chat.topicId,
            parentId: user.id,
            role: 'assistant',
            status,
            data: { parts: [{ type: 'text', text: 'Understood.' }] },
            messageSnapshot: chat.response.messageSnapshot
          })
          .returning()
          .all()
        users.push(user.id)
        parentId = response.id
        dbh.db.update(topicTable).set({ activeNodeId: parentId }).where(eq(topicTable.id, chat.topicId)).run()
        dreaming.authorizeSubmission('assistant', chat.topicId, chat.assistantId)?.(user.id, user.data.parts ?? [])
        chats.fire({ topicId: chat.topicId, turnId: parentId, completedAt: Date.now(), memoryResponseIds: [parentId] })
      }
    }
    append(count - 1)
    return { chat, users, append, key: `memory:extraction:assistant/${chat.topicId}` }
  }

  it.each([
    ['changed', String.raw`Path "home" at C:\old`, 'I now live in Suzhou.'],
    ['corrected', 'Old address', 'I have always lived in Suzhou.'],
    ['qualified', 'Coffee after lunch', 'Coffee after lunch except on night shifts.']
  ] as const)(
    'automatically applies an explicit %s correction and keeps later batches moving',
    async (correction, oldFact, replacement) => {
      await save(`- ${JSON.stringify(oldFact)}\n- "Prefers Chinese"\n`)
      const oldSession = memory.open({ scope, assertAuthorized: () => undefined })
      expect((await memory.entrySnapshot('correction-chat', oldSession)).content).toContain(JSON.stringify(oldFact))
      oldSession.dispose()
      const batch = batchConversation(8, replacement)
      generate.mockImplementationOnce(async () => {
        const reply = JSON.parse(automaticReply([{ kind: 'personal_fact', quote: replacement }]))
        Object.assign(reply.candidates[0], {
          text: replacement,
          action: 'correct',
          correction,
          existing: [{ path: 'MEMORY.md', quote: oldFact }]
        })
        return { text: JSON.stringify(reply), finishReason: 'stop' }
      })
      expect(await dreaming.execute(job())).toMatchObject({ saved: 1 })
      expect((await session.read('MEMORY.md')).content).toBe(`- "${replacement}"\n- "Prefers Chinese"\n`)
      const nextSession = memory.open({ scope, assertAuthorized: () => undefined })
      expect((await memory.entrySnapshot('correction-chat', nextSession)).content).toContain(replacement)
      nextSession.dispose()
      expect((await session.revisions())[0].retirement?.reason).toBe(correction)
      batch.append(8)
      generate.mockResolvedValueOnce({
        text: JSON.stringify({ outcome: 'no_eligible', reason: 'Already recorded', candidates: [] }),
        finishReason: 'stop'
      })
      await dreaming.execute(job())
      expect(readExtractionState(batch.key)?.pending).toEqual([])
    }
  )

  it('resumes a partially written multi-file correction from its durable file versions', async () => {
    await save('- "Old address"\n')
    await save('- "Old address"\n', '.memories/address.md')
    const batch = batchConversation(8, 'Please correct this: I now live in Suzhou.')
    generate.mockImplementation(async (input) => {
      const reply = JSON.parse(automaticReply([{ kind: 'personal_fact', quote: 'I now live in Suzhou.' }]))
      const files = JSON.parse(input.prompt!).existingMemory as Array<{ path: string; content: string }>
      Object.assign(reply.candidates[0], {
        text: 'Lives in Suzhou.',
        action: 'correct',
        correction: 'changed',
        existing: files
          .filter((file) => file.content.includes('Old address'))
          .map((file) => ({ path: file.path, quote: 'Old address' }))
      })
      return { text: JSON.stringify(reply), finishReason: 'stop' }
    })
    const open = memory.open.bind(memory)
    let attempt = 0
    vi.spyOn(memory, 'open').mockImplementation((...args) => {
      const opened = open(...args)
      if (args[1] === 'extraction') {
        const commit = opened.commit.bind(opened)
        opened.commit = async (mutations, ...rest) => {
          attempt++
          if (attempt === 2) throw new DOMException('Preempted before the second write', 'AbortError')
          if (attempt > 2) return commit(mutations, ...rest)
          const result = await commit(mutations.slice(0, 1), ...rest)
          return {
            ...result,
            files: [
              ...result.files,
              { path: 'MEMORY.md', hash: (await session.read('MEMORY.md')).hash, outcome: 'unchanged' }
            ],
            error: 'Injected partial commit'
          }
        }
      }
      return opened
    })
    await expect(dreaming.execute(job())).rejects.toMatchObject({ reason: 'conflict' })
    const pending = readExtractionState(batch.key)!
    expect(pending.prepared?.files).toHaveLength(2)
    expect(pending.pending).toHaveLength(8)
    expect((await session.read('.memories/address.md')).content).not.toContain('Old address')
    await dreaming._doStop()
    BaseService.resetInstances()
    dreaming = new MemoryDreamingService()
    await dreaming._doInit()
    vi.spyOn(Date, 'now').mockReturnValue(pending.retryAt)
    await expect(dreaming.execute(job())).rejects.toMatchObject({ name: 'AbortError' })
    const interrupted = readExtractionState(batch.key)!
    expect(interrupted.prepared).toEqual(pending.prepared)
    await dreaming._doStop()
    BaseService.resetInstances()
    dreaming = new MemoryDreamingService()
    await dreaming._doInit()
    vi.spyOn(Date, 'now').mockReturnValue(interrupted.retryAt)
    generate.mockResolvedValueOnce({ text: automaticReply([]), finishReason: 'stop' })
    await expect(dreaming.execute(job())).rejects.toMatchObject({ reason: 'output' })
    const retry = readExtractionState(batch.key)!
    expect(retry.prepared).toEqual(pending.prepared)
    vi.spyOn(Date, 'now').mockReturnValue(retry.retryAt)
    expect(await dreaming.execute(job())).toMatchObject({ saved: 1 })
    expect(readExtractionState(batch.key)?.pending).toEqual([])
    expect((await session.read('.memories/address.md')).content).toContain('Lives in Suzhou.')
    expect(await session.revisions()).toHaveLength(2)
  })

  it('keeps both facts when one raw list row is another decoded fact', async () => {
    const raw = '- "Old address"'
    const original = raw + '\n- ' + JSON.stringify(raw) + '\n'
    await save(original)
    batchConversation(8, 'I now live in Suzhou.')
    generate.mockImplementation(async () => {
      const reply = JSON.parse(automaticReply([{ kind: 'personal_fact', quote: 'I now live in Suzhou.' }]))
      Object.assign(reply.candidates[0], {
        action: 'correct',
        correction: 'changed',
        existing: [{ path: 'MEMORY.md', quote: raw }]
      })
      return { text: JSON.stringify(reply), finishReason: 'stop' }
    })
    expect(await dreaming.execute(job())).toMatchObject({ saved: 0, outcomes: ['conflict'] })
    expect((await session.read('MEMORY.md')).content).toBe(original)
  })

  it.each(['sharing', 'generation'] as const)(
    'requires %s permission when the original input was submitted',
    async (setting) => {
      await application.get('PreferenceService').set('feature.memory.dreaming.enabled', false)
      if (setting === 'generation')
        await application.get('PreferenceService').set('feature.memory.generation.enabled', false)
      const chat = conversation(setting !== 'sharing')
      if (setting === 'sharing')
        assistantDataService.update(chat.assistantId, { settings: { enableSharedMemory: true } })
      else await application.get('PreferenceService').set('feature.memory.generation.enabled', true)
      const [retry] = dbh.db
        .insert(messageTable)
        .values({
          topicId: chat.topicId,
          parentId: chat.user.id,
          role: 'assistant',
          status: 'success',
          data: { parts: [] },
          messageSnapshot: chat.response.messageSnapshot
        })
        .returning()
        .all()
      chats.fire({ topicId: chat.topicId, turnId: retry.id, completedAt: Date.now(), memoryResponseIds: [retry.id] })
      expect(await flushExtraction()).toMatchObject({ idle: true })
      expect(generate).not.toHaveBeenCalled()
    }
  )

  it('keeps an explicit goal with uncertain details and binds next year to its source date', async () => {
    const sourceDate = new Date(Date.now() + 1000)
    vi.spyOn(Date, 'now').mockReturnValue(sourceDate.getTime())
    batchConversation(8, 'I hope to reach the quarterfinals next year; the tournament is undecided.')
    generate.mockImplementationOnce(async () => {
      const reply = JSON.parse(
        automaticReply([
          { kind: 'uncertain', quote: 'I hope to reach the quarterfinals next year; the tournament is undecided.' }
        ])
      )
      Object.assign(reply.candidates[0], { scope: 'personal', time: 'next year' })
      return { text: JSON.stringify(reply), finishReason: 'stop' }
    })
    expect(await dreaming.execute(job())).toMatchObject({ saved: 1 })
    const content = (await session.read('MEMORY.md')).content
    expect(content).toContain(String(sourceDate.getUTCFullYear() + 1))
    expect(content).toContain(sourceDate.toISOString().slice(0, 10))
    expect(content).not.toMatch(/timezone|时区/)
    expect(content).toContain('undecided')
  })

  it('skips a stopped whole turn inside the fixed sixteen-message window', async () => {
    const batch = batchConversation(4)
    batch.append(1, 'paused')
    batch.append(4)
    generate.mockImplementation(async () => ({ text: automaticReply(), finishReason: 'stop' }))
    expect(await dreaming.execute(job())).toMatchObject({ saved: 1 })
    const input = JSON.parse(generate.mock.calls[0][0].prompt!)
    expect(input.messages.filter((m: { role: string }) => m.role === 'user').map((m: { id: string }) => m.id)).toEqual(
      batch.users.slice(1).filter((id) => id !== batch.users[4])
    )
    expect(input.contextGaps).toHaveLength(1)
    expect(readExtractionState(batch.key)?.pending).toEqual([])
    expect(readExtractionState(batch.key)?.skippedBudget).toBe(1)
  })

  it('keeps admitted turns after ordinary owner configuration changes', async () => {
    const batch = batchConversation(8)
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 100)
    assistantDataService.update(batch.chat.assistantId, { name: 'Renamed memory assistant', prompt: 'Be helpful.' })
    batch.append(8)
    generate.mockImplementation(async () => ({ text: automaticReply(), finishReason: 'stop' }))
    expect(await dreaming.execute(job())).toMatchObject({ saved: 1 })
    expect(readExtractionState(batch.key)?.pending).toHaveLength(8)
    expect(await dreaming.execute(job())).toMatchObject({ saved: 0 })
    expect(readExtractionState(batch.key)?.pending).toEqual([])
  })

  it('keeps queued turns across backup inspection and a rejected clear', async () => {
    const batch = batchConversation(8)
    memory.pause('backup').dispose()
    const preview = await session.previewClear()
    await save('Concurrent edit')
    await expect(session.clear(preview.token, approve)).rejects.toThrow()
    expect(readExtractionState(batch.key)?.pending).toHaveLength(8)
    await save('Another file', '.memories/topic.md')
    const clear = await session.previewClear()
    const write = memoryFiles.writeMemoryBytes
    const fail = vi.spyOn(memoryFiles, 'writeMemoryBytes').mockImplementation(async (...args) => {
      if (args[0] === application.getPath('feature.memory.data')) throw new Error('Write failed')
      return write(...args)
    })
    const result = await session.clear(clear.token, approve)
    fail.mockRestore()
    expect(result.files.map((file) => file.outcome)).toEqual(['unchanged', 'unchanged'])
    expect(readExtractionState(batch.key)?.pending).toHaveLength(8)
    const stateBeforeStaging = dbh.db.select().from(appStateTable).all()
    const hold = memory.pause('backup restore')
    memory.invalidateAll()
    expect(dbh.db.select().from(appStateTable).all()).toEqual(stateBeforeStaging)
    hold.dispose()
  })

  it.each(['clear', 'recovery', 'unchanged'] as const)(
    'reconciles a lost %s notification before dispatch on restart',
    async (action) => {
      await save('Before')
      await save('Withdrawn')
      const batch = batchConversation(8)
      // Stop at the exact boundary after file writes and before the SQLite acknowledgement.
      vi.spyOn(extractionState, 'finishExtractionInvalidation').mockImplementationOnce(() => {
        throw new Error('simulated process exit')
      })
      if (action === 'unchanged') {
        const write = memoryFiles.writeMemoryBytes
        vi.spyOn(memoryFiles, 'writeMemoryBytes').mockImplementation(async (...args) => {
          if (args[0] === application.getPath('feature.memory.data')) throw new Error('disk full')
          return write(...args)
        })
      }
      const operation =
        action === 'recovery'
          ? session.recover((await session.previewRecovery())!.token, approve)
          : session.clear((await session.previewClear()).token, approve)
      await expect(operation).rejects.toThrow('simulated process exit')
      expect(readExtractionState(batch.key)?.pending).toHaveLength(8)
      const file = await session.read('MEMORY.md')
      if (action === 'recovery') expect(file.content).toBe('Before')
      else if (action === 'clear') expect(file.content).not.toContain('Withdrawn')
      else expect(file.content).toBe('Withdrawn')
      if (action === 'recovery') {
        batch.append(1)
        await dreaming.execute(job())
        expect(readExtractionState(batch.key)?.pending.map((turn) => turn.messageId)).toEqual([batch.users[8]])
        expect(generate).not.toHaveBeenCalled()
      }
      await dreaming._doStop()
      await memory._doStop()
      BaseService.resetInstances()
      memory = new MemoryService()
      dreaming = new MemoryDreamingService()
      MockApplicationUtils.setService('MemoryService', memory)
      await memory._doInit()
      if (action === 'clear')
        vi.spyOn(memoryFiles, 'readMemoryBytes').mockRejectedValueOnce(new Error('unreadable shared file'))
      await dreaming._doInit()
      if (action === 'clear') {
        expect(readExtractionState(batch.key)?.pending).toHaveLength(8)
        await dreaming.execute(job())
      }
      expect(readExtractionState(batch.key)?.pending).toHaveLength(
        action === 'unchanged' ? 8 : action === 'recovery' ? 1 : 0
      )
      if (action !== 'unchanged') {
        await dreaming.execute(job())
        expect(generate).not.toHaveBeenCalled()
      }
    }
  )

  it('continues a due batch when its final response becomes ineligible', async () => {
    const batch = batchConversation(8)
    const end = dbh.db.select().from(topicTable).where(eq(topicTable.id, batch.chat.topicId)).get()!.activeNodeId!
    dbh.db.update(messageTable).set({ status: 'paused' }).where(eq(messageTable.id, end)).run()
    generate.mockImplementation(async () => ({ text: automaticReply(), finishReason: 'stop' }))
    expect(await dreaming.execute(job())).toMatchObject({ saved: 1 })
    expect(readExtractionState(batch.key)).toMatchObject({ completed: batch.users[6], skippedSource: 1, pending: [] })
  })

  it('retains pending sources when reading their owner fails transiently', async () => {
    const batch = batchConversation(8)
    vi.spyOn(topicService, 'getById').mockImplementationOnce(() => {
      throw new Error('Database unavailable')
    })
    await expect(dreaming.execute(job())).rejects.toThrow('Database unavailable')
    expect(readExtractionState(batch.key)).toMatchObject({ attempts: 1, skippedSource: 0, outcome: 'failed' })
    expect(readExtractionState(batch.key)?.pending).toHaveLength(8)
  })

  it('reproposes after a known pre-write conflict without losing the concurrent edit', async () => {
    const batch = batchConversation(8)
    generate.mockImplementation(async () => ({ text: automaticReply(), finishReason: 'stop' }))
    const originalOpen = memory.open.bind(memory)
    let conflict = true
    vi.spyOn(memory, 'open').mockImplementation((...args) => {
      const opened = originalOpen(...args)
      if (args[1] === 'extraction') {
        const commit = opened.commit.bind(opened)
        opened.commit = async (...params) => {
          if (conflict) {
            conflict = false
            await save('Concurrent fact')
          }
          return commit(...params)
        }
      }
      return opened
    })
    await expect(dreaming.execute(job())).rejects.toBeInstanceOf(Error)
    expect(readExtractionState(batch.key)?.prepared).toBeUndefined()
    vi.spyOn(Date, 'now').mockReturnValue(readExtractionState(batch.key)!.retryAt)
    expect(await dreaming.execute(job())).toMatchObject({ saved: 1 })
    expect((await session.read('MEMORY.md')).content).toContain('Concurrent fact')
    expect(readExtractionState(batch.key)?.pending).toEqual([])
  })

  it('retires an uncertain changed commit without replaying it or consuming later turns', async () => {
    const batch = batchConversation(8)
    let prepared: ReturnType<typeof readExtractionState>
    const originalOpen = memory.open.bind(memory)
    vi.spyOn(memory, 'open').mockImplementation((...args) => {
      const opened = originalOpen(...args)
      if (args[1] === 'extraction') {
        const commit = opened.commit.bind(opened)
        opened.commit = async (...params) => {
          prepared = readExtractionState(batch.key)
          return commit(...params)
        }
      }
      return opened
    })
    generate.mockImplementation(async () => ({ text: automaticReply(), finishReason: 'stop' }))
    await dreaming.execute(job())
    writeExtractionState(batch.key, prepared!)
    await save('User replacement')
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() - 100)
    batch.append(1)
    generate.mockClear()
    expect(await dreaming.execute(job())).toMatchObject({ saved: 0, skippedConflict: 8 })
    expect(generate).not.toHaveBeenCalled()
    expect((await session.read('MEMORY.md')).content).toBe('User replacement')
    expect(readExtractionState(batch.key)).toMatchObject({ outcome: 'skipped', skippedConflict: 8 })
    const conflicted = readExtractionState(batch.key)!.recent.find((ticket) => ticket.messageId === batch.users[7])!
    generate.mockResolvedValueOnce({
      text: JSON.stringify({ outcome: 'no_eligible', reason: 'No fact to add', candidates: [] }),
      finishReason: 'stop'
    })
    await expect(
      dreaming.previewExtraction({ source: conflicted.input, fromMessageId: batch.users[0] }, () => undefined)
    ).resolves.toMatchObject({ mode: 'preview' })
    generate.mockClear()
    expect(readExtractionState(batch.key)?.pending.map((t) => t.messageId)).toEqual(batch.users.slice(8))
    vi.spyOn(Date, 'now').mockReturnValue(nextExtractionDaily(Date.now()) + 1)
    generate.mockImplementation(async () => ({ text: automaticReply([]), finishReason: 'stop' }))
    expect(await dreaming.execute(job())).toMatchObject({ saved: 0 })
    const messages = JSON.parse(generate.mock.calls[0][0].prompt!).messages
    expect(messages.filter((m: { role: string }) => m.role === 'user').map((m: { id: string }) => m.id)).toEqual([
      batch.users[8]
    ])
    expect((await session.read('MEMORY.md')).content).toBe('User replacement')
  })

  it('settles an applied append even when the commit reports a save warning', async () => {
    const batch = batchConversation(8)
    const originalOpen = memory.open.bind(memory)
    vi.spyOn(memory, 'open').mockImplementation((...args) => {
      const opened = originalOpen(...args)
      if (args[1] === 'extraction') {
        const commit = opened.commit.bind(opened)
        opened.commit = async (...params) => ({ ...(await commit(...params)), error: 'Backup status write failed' })
      }
      return opened
    })
    generate.mockImplementation(async () => ({ text: automaticReply(), finishReason: 'stop' }))
    expect(await dreaming.execute(job())).toMatchObject({ saved: 1, warning: 'Backup status write failed' })
    expect(readExtractionState(batch.key)?.pending).toEqual([])
    expect(dreaming.status(scope).lastResult).toMatchObject({ outcome: 'failed', reason: 'backup' })
  })

  it('extracts once at eight successful turns and never counts duplicate completions', async () => {
    const batch = batchConversation(7)
    generate.mockImplementation(async () => ({ text: automaticReply(), finishReason: 'stop' }))
    expect(await dreaming.execute(job())).toEqual({ idle: true })
    expect(generate).not.toHaveBeenCalled()
    batch.append(1)
    expect(await dreaming.execute(job())).toMatchObject({ saved: 1 })
    const input = JSON.parse(generate.mock.calls[0][0].prompt!)
    expect(input.messages.filter((m: { role: string }) => m.role === 'user').map((m: { id: string }) => m.id)).toEqual(
      batch.users
    )
    expect(input.messages).toHaveLength(16)
    expect(input.messages.at(-1)).toMatchObject({
      role: 'assistant',
      id: dbh.db.select().from(topicTable).where(eq(topicTable.id, batch.chat.topicId)).get()!.activeNodeId
    })
    expect(readExtractionState(batch.key)?.completed).toBe(batch.users[7])
    batch.chat.emit()
    expect(await dreaming.execute(job())).toEqual({ idle: true })
    batch.append(8)
    expect(await dreaming.execute(job())).toMatchObject({ saved: 0 })
    batch.chat.emit()
    expect(readExtractionState(batch.key)?.pending).toEqual([])
    expect(readExtractionState(batch.key)?.completed).toBe(batch.users[15])
    expect((await session.read('MEMORY.md')).content).toBe('- "I prefer concise answers."\n')
  })

  it('flushes fewer than eight turns at local 21:00 and survives a restart', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(new Date(2030, 0, 1, 20).getTime())
    const batch = batchConversation(3)
    generate.mockImplementation(async () => ({ text: automaticReply(), finishReason: 'stop' }))
    expect(await dreaming.execute(job())).toEqual({ idle: true })
    await dreaming._doStop()
    BaseService.resetInstances()
    dreaming = new MemoryDreamingService()
    await dreaming._doInit()
    vi.spyOn(Date, 'now').mockReturnValue(new Date(2030, 0, 1, 21).getTime())
    expect(await dreaming.execute(job())).toMatchObject({ saved: 1 })
    expect(readExtractionState(batch.key)?.pending).toEqual([])
    expect(await dreaming.execute(job())).toEqual({ idle: true })
    expect(nextExtractionDaily(Date.now())).toBe(new Date(2030, 0, 2, 21).getTime())
  })

  it('does not authorize a regenerated input from a legacy cursor alone', async () => {
    await application.get('PreferenceService').set('feature.memory.dreaming.enabled', false)
    const chat = conversation()
    const key = `memory:extraction:assistant/${chat.topicId}`
    dbh.db
      .update(appStateTable)
      .set({
        value: {
          createdAt: chat.user.createdAt,
          messageId: chat.user.id,
          hash: 'legacy',
          outcome: 'admitted'
        }
      })
      .where(eq(appStateTable.key, key))
      .run()
    chat.emit()
    expect(readExtractionState(key)).toBeUndefined()
    expect(await flushExtraction()).toMatchObject({ idle: true })
    expect(generate).not.toHaveBeenCalled()
  })

  it('retries twice ten minutes apart and then waits for the next daily deadline', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(new Date(2030, 0, 1, 10).getTime())
    const batch = batchConversation(8)
    const started = Date.now()
    generate.mockRejectedValue(new Error('offline'))
    for (let attempt = 1; attempt <= 3; attempt++) {
      await expect(dreaming.execute(job())).rejects.toBeInstanceOf(Error)
      const state = readExtractionState(batch.key)!
      expect(state.attempts).toBe(attempt)
      expect(state.completed).toBeUndefined()
      expect(state.pending).toHaveLength(8)
      expect(state.retryAt).toBe(attempt < 3 ? started + attempt * 600_000 : new Date(2030, 0, 1, 21).getTime())
      vi.spyOn(Date, 'now').mockReturnValue(state.retryAt - 1)
      expect(await dreaming.execute(job())).toEqual({ idle: true })
      vi.spyOn(Date, 'now').mockReturnValue(state.retryAt)
    }
    generate.mockImplementation(async () => ({ text: automaticReply(), finishReason: 'stop' }))
    expect(await dreaming.execute(job())).toMatchObject({ saved: 1 })
    expect(readExtractionState(batch.key)?.pending).toEqual([])
    expect((await session.read('MEMORY.md')).content).toContain('I prefer concise answers.')
  })

  it('catches up the missed daily cutoff without including later turns', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(new Date(2030, 0, 1, 20).getTime())
    const batch = batchConversation(3)
    vi.spyOn(Date, 'now').mockReturnValue(new Date(2030, 0, 1, 22).getTime())
    batch.append(2)
    generate.mockImplementation(async () => ({ text: automaticReply(), finishReason: 'stop' }))
    expect(await dreaming.execute(job())).toMatchObject({ saved: 1 })
    const messages = JSON.parse(generate.mock.calls[0][0].prompt!).messages
    expect(messages.filter((m: { role: string }) => m.role === 'user').map((m: { id: string }) => m.id)).toEqual(
      batch.users.slice(0, 3)
    )
    expect(readExtractionState(batch.key)?.pending.map((t) => t.messageId)).toEqual(batch.users.slice(3))
    expect(await dreaming.execute(job())).toEqual({ idle: true })
  })

  it('keeps the batch endpoint fixed while new turns arrive and deduplicates a committed replay', async () => {
    const batch = batchConversation(8)
    let prepared: ReturnType<typeof readExtractionState>
    generate.mockImplementation(async () => {
      batch.append(1)
      return { text: automaticReply(), finishReason: 'stop' }
    })
    // Capture the persisted intent at the actual file write, before its completion cursor.
    const originalOpen = memory.open.bind(memory)
    vi.spyOn(memory, 'open').mockImplementation((...args) => {
      const opened = originalOpen(...args)
      const originalCommit = opened.commit.bind(opened)
      opened.commit = async (...params) => {
        const result = await originalCommit(...params)
        prepared = readExtractionState(batch.key)
        return result
      }
      return opened
    })
    expect(await dreaming.execute(job())).toMatchObject({ saved: 1 })
    expect(readExtractionState(batch.key)?.pending.map((t) => t.messageId)).toEqual([batch.users[8]])
    expect(prepared?.prepared).toBeDefined()
    writeExtractionState(batch.key, prepared!)
    generate.mockClear()
    expect(await dreaming.execute(job())).toMatchObject({ recovered: true })
    expect(generate).not.toHaveBeenCalled()
    expect((await session.read('MEMORY.md')).content).toBe('- "I prefer concise answers."\n')
  })

  it('keeps the newest complete turns within budget and reports excluded turns', async () => {
    const batch = batchConversation(8, 'I prefer concise answers. ' + 'context '.repeat(650))
    const received = new Set<string>()
    generate.mockImplementation(async (input) => {
      const prompt = JSON.parse(input.prompt!)
      for (const m of prompt.messages ?? []) if (m.role === 'user') received.add(m.id)
      return {
        text: JSON.stringify({ outcome: 'no_eligible', reason: 'Nothing new', candidates: [] }),
        finishReason: 'stop'
      }
    })
    for (let i = 0; i < 8 && readExtractionState(batch.key)?.pending.length; i++) await dreaming.execute(job())
    expect([...received].filter((id) => batch.users.includes(id))).toEqual(batch.users.slice(2))
    expect(readExtractionState(batch.key)?.skippedBudget).toBe(2)
    expect(readExtractionState(batch.key)?.pending).toEqual([])
    expect((await session.read('MEMORY.md')).content ?? '').toBe('')
  })

  it('excludes edits made after admission and records oversized turns as budget skips', async () => {
    const batch = batchConversation(1)
    dbh.db
      .update(messageTable)
      .set({ data: { parts: [{ type: 'text', text: 'I prefer detailed answers.' }] } })
      .where(eq(messageTable.id, batch.users[0]))
      .run()
    generate.mockImplementation(async () => ({
      text: automaticReply([{ kind: 'preference', quote: 'I prefer detailed answers.' }]),
      finishReason: 'stop'
    }))
    expect(await flushExtraction()).toMatchObject({ saved: 0, skippedSource: 1 })
    expect(generate).not.toHaveBeenCalled()
    const oversized = batchConversation(1, 'x'.repeat(8001))
    expect(await flushExtraction()).toMatchObject({ saved: 0, skippedBudget: 1 })
    expect(readExtractionState(oversized.key)).toMatchObject({ reason: 'budget', outcome: 'skipped', skippedBudget: 1 })
    expect(readExtractionState(oversized.key)?.pending).toHaveLength(0)
    expect(readExtractionState(oversized.key)?.completed).toBeUndefined()
    expect(generate).not.toHaveBeenCalled()
  })

  it('omits an edited middle turn from the other admitted turns sent to the model', async () => {
    const batch = batchConversation(8)
    dbh.db
      .update(messageTable)
      .set({ data: { parts: [{ type: 'text', text: 'Later private text' }] } })
      .where(eq(messageTable.id, batch.users[3]))
      .run()
    generate.mockImplementation(async () => ({ text: automaticReply(), finishReason: 'stop' }))
    expect(await dreaming.execute(job())).toMatchObject({ saved: 1 })
    expect(generate.mock.calls[0][0].prompt).not.toContain('Later private text')
    expect(readExtractionState(batch.key)?.skippedSource).toBe(1)
  })

  it.each(['unchanged', 'edited', 'disabled'] as const)(
    'includes only admitted versions as context after a turn is %s',
    async (scenario) => {
      const batch = batchConversation(1)
      generate.mockImplementation(async () => ({ text: automaticReply(), finishReason: 'stop' }))
      await flushExtraction()
      if (scenario === 'edited') {
        dbh.db
          .update(messageTable)
          .set({ data: { parts: [{ type: 'text', text: 'Edited private fact' }] } })
          .where(eq(messageTable.id, batch.users[0]))
          .run()
      } else if (scenario === 'disabled') {
        assistantDataService.update(batch.chat.assistantId, { settings: { enableSharedMemory: false } })
        batch.append(1)
        assistantDataService.update(batch.chat.assistantId, { settings: { enableSharedMemory: true } })
      }
      batch.append(1)
      generate.mockClear()
      await flushExtraction()
      const prompt = JSON.parse(generate.mock.calls[0][0].prompt!)
      expect(
        prompt.messages.filter((m: { role: string }) => m.role === 'user').map((m: { id: string }) => m.id)
      ).toEqual(scenario === 'unchanged' ? batch.users : [batch.users.at(-1)])
      if (scenario !== 'unchanged')
        expect(prompt.contextGaps.length + Number(prompt.leftContextIncomplete)).toBeGreaterThan(0)
    }
  )

  it('charges a timed-out model request against the extraction retry budget', async () => {
    const batch = batchConversation(8)
    const controller = new AbortController()
    generate.mockImplementationOnce(async () => {
      controller.abort(Object.assign(new Error('Job timed out'), { name: 'JobHandlerTimeoutError' }))
      throw controller.signal.reason
    })
    await expect(dreaming.execute({ ...job(), signal: controller.signal })).rejects.toMatchObject({
      reason: 'unavailable'
    })
    expect(readExtractionState(batch.key)?.attempts).toBe(1)
  })

  it('keeps conversation counts separate and excludes a deselected branch from daily extraction', async () => {
    const first = batchConversation(8)
    const second = batchConversation(7)
    dbh.db
      .update(topicTable)
      .set({ activeNodeId: first.chat.response.id })
      .where(eq(topicTable.id, first.chat.topicId))
      .run()
    // The already-due batch keeps its valid prefix after the branch changes.
    generate.mockImplementation(async () => ({ text: automaticReply(), finishReason: 'stop' }))
    expect(await dreaming.execute(job())).toMatchObject({ saved: 1 })
    expect(readExtractionState(first.key)).toMatchObject({ pending: [], skippedSource: 7 })
    expect(await dreaming.execute(job())).toEqual({ idle: true })
    vi.spyOn(Date, 'now').mockReturnValue(nextExtractionDaily(Date.now()) + 1)
    await Promise.all([dreaming.execute(job()), dreaming.execute(job())])
    expect(generate).toHaveBeenCalledTimes(2)
    const users = generate.mock.calls.map(([input]) =>
      JSON.parse(input.prompt!)
        .messages.filter((m: { role: string }) => m.role === 'user')
        .map((m: { id: string }) => m.id)
    )
    expect(users).toEqual([[first.users[0]], second.users])
    expect(await dreaming.execute(job())).toEqual({ idle: true })
  })

  it.each([true, false])('blocks preview for forgotten source (known=%s)', async (known) => {
    const { chat, range, admit } = previewFixture()
    admit()
    await save('')
    const content = serializeMemoryEntries([
      {
        schemaVersion: 1,
        id: 'forgotten',
        status: 'forgotten',
        text: '',
        derivedFrom: [],
        sources: known
          ? [{ kind: 'chat', conversationId: chat.topicId, messageId: chat.user.id, sourceVersion: 'old-version' }]
          : []
      }
    ])
    const target = application.getPath('feature.memory.data', 'MEMORY.md')
    await writeFile(target, content)
    const inputs: string[] = []
    generate.mockImplementation(async (input) => {
      inputs.push(input.prompt ?? '')
      return { text: JSON.stringify(candidateReply(input)), finishReason: 'stop' }
    })
    await expect(dreaming.previewExtraction(range, () => undefined)).rejects.toThrow()
    expect(inputs).toEqual([])
    expect(await readFile(target, 'utf8')).toBe(content)
  })

  it('filters actual candidate input and rejects a result after scope state changes', async () => {
    const { range, admit } = previewFixture()
    admit()
    await save('')
    const target = application.getPath('feature.memory.data', 'MEMORY.md')
    const entries = [
      {
        schemaVersion: 1 as const,
        id: 'old',
        status: 'expired' as const,
        text: 'expired secret',
        derivedFrom: [],
        sources: [
          { kind: 'chat' as const, conversationId: 'other-topic', messageId: 'other-message', sourceVersion: 'v1' }
        ]
      }
    ]
    await writeFile(target, serializeMemoryEntries(entries))
    let inputText: string | undefined
    generate.mockImplementationOnce(async (input) => {
      inputText = input.prompt!
      await writeFile(target, serializeMemoryEntries([{ ...entries[0], status: 'forgotten', text: '' }]))
      return { text: JSON.stringify(candidateReply(input)), finishReason: 'stop' }
    })
    await expect(dreaming.previewExtraction(range, () => undefined)).rejects.toThrow()
    expect(inputText).toContain('messages')
    expect(inputText).not.toContain('expired secret')
    expect(await readFile(target, 'utf8')).toContain('forgotten')
  })

  it('defers dispatch when the service stops during recovery reconciliation', async () => {
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    vi.spyOn(extractionState, 'withReconciledExtractionHistory').mockImplementationOnce(async (run) => {
      started.resolve()
      await release.promise
      return run()
    })
    const before = readDreamingState(scope)
    const dispatch = dreaming.execute(job())
    await started.promise
    const stop = dreaming._doStop()
    release.resolve()
    await expect(dispatch).resolves.toEqual({ deferred: true })
    await stop
    expect(readDreamingState(scope)).toEqual(before)
  })

  it('defers work when the application quits while reconciliation is pending', async () => {
    const before = readDreamingState(scope)
    const app = application as { isQuitting: boolean }
    vi.spyOn(extractionState, 'withReconciledExtractionHistory').mockImplementationOnce(async (run) => {
      app.isQuitting = true
      return run()
    })
    try {
      await expect(dreaming.execute(job())).resolves.toEqual({ deferred: true })
      expect(readDreamingState(scope)).toEqual(before)
      expect(generate).not.toHaveBeenCalled()
    } finally {
      app.isQuitting = false
    }
  })

  it('can preview nine completed turns with intact receipts', async () => {
    const batch = batchConversation(9)
    extractionState.completeExtraction(batch.key, batch.users[7], 'done')
    extractionState.completeExtraction(batch.key, batch.users[8], 'done')
    const last = readExtractionState(batch.key)!.recent.at(-1)!
    generate.mockResolvedValue({
      text: JSON.stringify({ outcome: 'no_eligible', reason: 'No useful fact', candidates: [] }),
      finishReason: 'stop'
    })
    await expect(
      dreaming.previewExtraction({ source: last.input, fromMessageId: batch.users[0] }, () => undefined)
    ).resolves.toMatchObject({ mode: 'preview' })
  })

  it('admits first-filled content even when its reserved row predates recovery', async () => {
    const chat = conversation()
    await save('Before')
    await save('Withdrawn')
    await session.recover((await session.previewRecovery())!.token, approve)
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 100)
    const parts = [{ type: 'text' as const, text: 'Newly filled after recovery' }]
    dbh.db.update(messageTable).set({ data: { parts } }).where(eq(messageTable.id, chat.user.id)).run()
    dbh.db.update(messageTable).set({ createdAt: Date.now() }).where(eq(messageTable.id, chat.response.id)).run()
    dreaming.authorizeSubmission('assistant', chat.topicId, chat.assistantId)?.(chat.user.id, parts)
    chat.emit()
    const state = readExtractionState(`memory:extraction:assistant/${chat.topicId}`)!
    expect(state.pending.map((ticket) => ticket.messageId)).toEqual([chat.user.id])
    generate.mockResolvedValue({
      text: JSON.stringify({ outcome: 'no_eligible', reason: 'No useful fact', candidates: [] }),
      finishReason: 'stop'
    })
    await expect(
      dreaming.previewExtraction({ source: state.pending[0].input, fromMessageId: chat.user.id }, () => undefined)
    ).resolves.toMatchObject({ mode: 'preview' })
  })

  it('requires completed admissions for each turn of an explicit preview after restart', async () => {
    const { chat, range, admit } = previewFixture()
    await expect(dreaming.previewExtraction(range, () => undefined)).rejects.toThrow()
    admit()
    extractionState.invalidateExtractions(`assistant/${chat.assistantId}`)
    await dreaming._doStop()
    BaseService.resetInstances()
    dreaming = new MemoryDreamingService()
    await dreaming._doInit()
    await expect(dreaming.previewExtraction(range, () => undefined)).rejects.toThrow()
    expect(generate).not.toHaveBeenCalled()
  })

  it('previews a complete multi-turn candidate with topic memory without saving, advancing a cursor or reading a sibling', async () => {
    const { chat, range, admit } = previewFixture()
    admit()
    await save('已有入口')
    await save('本机仍然执行其他构建。', '.memories/build.md')
    const source = readExtractionRange(range, 0)
    const existing = await session.read('.memories/build.md')
    dbh.db
      .insert(messageTable)
      .values({
        topicId: chat.topicId,
        parentId: chat.user.parentId,
        role: 'user',
        status: 'success',
        data: { parts: [{ type: 'text', text: 'Sibling must not be read' }] }
      })
      .run()
    generate.mockImplementationOnce(async (input) => {
      const prompt = JSON.parse(input.prompt!)
      expect(prompt.messages.map((message: { role: string }) => message.role)).toEqual(['user', 'assistant', 'user'])
      expect(input.prompt).not.toContain('Sibling must not be read')
      expect(prompt.existingMemory).toContainEqual(
        expect.objectContaining({ path: '.memories/build.md', content: '本机仍然执行其他构建。' })
      )
      for (const message of source.messages) expect(input.prompt).not.toContain(message.version)
      expect(input.prompt).not.toContain(existing.hash!)
      const reply = candidateReply(input)
      Object.assign(reply.candidates[0], {
        action: 'exists',
        existing: [{ path: '.memories/build.md', quote: '本机仍然执行其他构建。' }]
      })
      return { text: JSON.stringify(reply), finishReason: 'stop' }
    })
    const before = dbh.db.select().from(appStateTable).all()
    const result = await dreaming.previewExtraction(range, () => undefined)
    expect(result).toMatchObject({
      mode: 'preview',
      saveBlocked: 'forgetting_protection_required',
      calls: 1,
      candidates: [{ action: 'out_of_scope', evidence: [{ messageId: chat.user.id }, {}] }]
    })
    expect((await session.read('MEMORY.md')).content).toBe('已有入口')
    expect(result.candidates[0].evidence).toEqual(
      source.messages
        .filter((message) => message.role === 'user')
        .map((message) => ({ messageId: message.id, version: message.version, quote: message.text }))
    )
    expect(result.candidates[0].existing).toEqual([
      { path: '.memories/build.md', version: existing.hash, quote: '本机仍然执行其他构建。' }
    ])
    expect((await session.read('.memories/build.md')).content).toBe('本机仍然执行其他构建。')
    expect(dbh.db.select().from(appStateTable).all()).toEqual(before)
  })

  it.each([
    'assistant-evidence',
    'invented-quote',
    'unknown-message',
    'injected-version',
    'invented-memory',
    'unknown-memory',
    'wrong-memory-quote'
  ])('rejects unsupported preview evidence: %s', async (kind) => {
    const { range, admit } = previewFixture()
    admit()
    generate.mockImplementationOnce(async (input) => {
      const output = candidateReply(input)
      const evidence = output.candidates[0].evidence[0]
      if (kind === 'assistant-evidence') {
        const message = JSON.parse(input.prompt!).messages[1]
        Object.assign(evidence, { messageId: message.id, quote: message.text })
      }
      if (kind === 'invented-quote') evidence.quote = '用户讨厌语音'
      if (kind === 'unknown-message') evidence.messageId = 'unknown'
      if (kind === 'injected-version') Object.assign(evidence, { version: 'stale' })
      if (kind === 'unknown-memory' || kind === 'wrong-memory-quote')
        Object.assign(output.candidates[0], {
          action: 'exists',
          existing: [{ path: kind === 'unknown-memory' ? '.memories/missing.md' : 'MEMORY.md', quote: 'invented' }]
        })
      if (kind === 'invented-memory') output.candidates[0].action = 'exists'
      return { text: JSON.stringify(output), finishReason: 'stop' }
    })
    await expect(dreaming.previewExtraction(range, () => undefined)).rejects.toMatchObject({ reason: 'output' })
    expect((await session.read('MEMORY.md')).content ?? '').toBe('')
  })

  it('rejects an unauthorized caller before reading sources or calling the model', async () => {
    const { range, admit } = previewFixture()
    admit()
    await expect(
      dreaming.previewExtraction(range, () => {
        throw new Error('denied')
      })
    ).rejects.toThrow('denied')
    expect(generate).not.toHaveBeenCalled()
  })

  it('does not revisit a range before the clear boundary, even on a manual preview', async () => {
    const { range, admit } = previewFixture()
    admit()
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 100)
    await session.clear((await session.previewClear()).token, approve)
    await expect(dreaming.previewExtraction(range, () => undefined)).rejects.toMatchObject({ reason: 'unavailable' })
    expect(generate).not.toHaveBeenCalled()
  })

  it('rejects a selected start on a sibling branch without sending any text to the model', async () => {
    const { chat, range, admit } = previewFixture()
    admit()
    const [sibling] = dbh.db
      .insert(messageTable)
      .values({
        topicId: chat.topicId,
        parentId: chat.user.parentId,
        role: 'user',
        status: 'success',
        data: { parts: [{ type: 'text', text: 'Other branch' }] }
      })
      .returning()
      .all()
    await expect(
      dreaming.previewExtraction({ ...range, fromMessageId: sibling.id }, () => undefined)
    ).rejects.toBeInstanceOf(Error)
    expect(generate).not.toHaveBeenCalled()
  })

  it('splits a selected range into overlapping complete messages and checks every selected message', async () => {
    const { chat, range, admit } = previewFixture('a'.repeat(7000), 'c'.repeat(7000), 'b'.repeat(7000))
    admit()
    const last = dbh.db.select().from(messageTable).where(eq(messageTable.id, range.source.responseId)).get()!
    generate.mockResolvedValue({
      text: JSON.stringify({ outcome: 'no_eligible', reason: 'Filler text only', candidates: [] }),
      finishReason: 'stop'
    })
    const result = await dreaming.previewExtraction(range, () => undefined)
    expect(result.calls).toBe(2)
    const inputs = generate.mock.calls.map(([input]) => JSON.parse(input.prompt!))
    expect(inputs[0].messages.map((message: { id: string }) => message.id)).toEqual([chat.user.id, chat.response.id])
    expect(inputs[1].messages.map((message: { id: string }) => message.id)).toEqual([chat.response.id, last.parentId])
    expect(inputs[1].leftContextIncomplete).toBe(true)
  })

  it.each(['independent', 'conflict', 'duplicate'] as const)(
    'preserves dated facts and their own evidence after relation review: %s',
    async (relation) => {
      const texts =
        relation === 'duplicate'
          ? [
              'I still need to collect my exchanged boots from Zara.',
              'My exchanged boots are still waiting at Zara for pickup.'
            ]
          : [
              'I ran 5K in 27:12 on February 1.',
              relation === 'conflict'
                ? 'Correction: my February 1 5K time was 25:50, not 27:12.'
                : 'I ran 5K in 25:50 on March 1.'
            ]
      const messages = texts.map((text, id) => ({
        id: String(id),
        role: 'user',
        version: `v${id}`,
        createdAt: Date.UTC(2023, id + 1, 2),
        text: text + ' '.repeat(7000)
      }))
      messages.splice(1, 0, { id: 'context', role: 'assistant', version: 'v0', createdAt: 0, text: 'x'.repeat(7000) })
      let batch = 0
      generate.mockImplementation(async (input) => {
        const prompt = JSON.parse(input.prompt!)
        if (prompt.messages) {
          const id = batch++
          return {
            finishReason: 'stop',
            text: JSON.stringify({
              outcome: 'candidates',
              reason: 'Useful personal event or pending errand',
              candidates: [
                {
                  ...candidateReply(input).candidates[0],
                  text: texts[id],
                  subject: 'user',
                  scope: 'personal',
                  kind:
                    relation === 'duplicate'
                      ? 'personal_fact'
                      : relation === 'conflict' && id === 1
                        ? 'decision'
                        : 'experience',
                  conditions: '',
                  time:
                    relation === 'duplicate' ? '' : id === 0 || relation === 'conflict' ? '2023-02-01' : '2023-03-01',
                  evidence: Array.from({ length: relation === 'conflict' ? 7 : 1 }, (_, n) => ({
                    messageId: String(id),
                    quote: texts[id] + ' '.repeat(n)
                  }))
                }
              ]
            })
          }
        }
        expect(prompt.candidates.map((c: { evidence: { createdAt: number }[] }) => c.evidence[0].createdAt)).toEqual(
          messages.filter((m) => m.role === 'user').map((m) => m.createdAt)
        )
        return {
          finishReason: 'stop',
          text: JSON.stringify({
            groups: [
              {
                ids: [0, 1],
                relation,
                reason:
                  relation === 'conflict'
                    ? 'The later user statement corrects the February 1 time from 27:12 to 25:50.'
                    : relation === 'duplicate'
                      ? 'Same unfinished Zara pickup.'
                      : 'Two separate dated races; both can be true.'
              }
            ]
          })
        }
      })
      const result = await extractContextCandidates(
        { messages, hash: 'quality-fixture' },
        [],
        new AbortController().signal,
        () => undefined
      )
      expect(result.candidates.map((c) => c.text)).toEqual(relation === 'duplicate' ? [texts[0]] : texts)
      expect(result.candidates.map((c) => c.action)).toEqual(
        relation === 'duplicate' ? ['add'] : relation === 'conflict' ? ['insufficient', 'insufficient'] : ['add', 'add']
      )
      if (relation === 'duplicate') {
        expect(result.candidates[0].evidence.map((e) => e.messageId)).toEqual(['0', '1'])
      } else {
        result.candidates.forEach((c, id) => {
          expect(c.evidence.every((e) => e.messageId === String(id) && e.version === `v${id}`)).toBe(true)
          expect(c.evidence).toHaveLength(relation === 'conflict' ? 7 : 1)
          expect(c.time).toBe(id === 0 || relation === 'conflict' ? '2023-02-01' : '2023-03-01')
        })
        if (relation === 'conflict') expect(result.candidates[1].reason).toContain('corrects the February 1 time')
      }
      expect(result.saveBlocked).toBe('forgetting_protection_required')
      expect((await session.read('MEMORY.md')).content ?? '').toBe('')
    }
  )

  it.each(['duplicate', 'independent', 'incomplete'] as const)(
    'compares overlapping recipe evidence: %s',
    async (relation) => {
      const quote = '平时两人份，聚餐六人份。'
      const messages = ['context', quote, 'more context'].map((text, id) => ({
        id: String(id),
        role: 'user',
        version: 'v1',
        createdAt: id,
        text: text + 'x'.repeat(7000)
      }))
      const texts = ['平时按两人份。', relation === 'duplicate' ? '日常默认两人份。' : '聚餐按六人份。']
      let batch = 0
      generate.mockImplementation(async (input) => {
        const prompt = JSON.parse(input.prompt!)
        if (prompt.messages) {
          const candidate = {
            ...candidateReply(input).candidates[0],
            subject: '用户',
            scope: 'personal',
            kind: 'preference',
            conditions: texts[batch],
            text: texts[batch++],
            evidence: [{ messageId: '1', quote }]
          }
          return {
            text: JSON.stringify({ outcome: 'candidates', reason: 'Recipe quantities', candidates: [candidate] }),
            finishReason: 'stop'
          }
        }
        expect(prompt.duplicateGroups).toContainEqual([0, 1])
        return {
          text: JSON.stringify({
            groups: [
              {
                ids: relation === 'incomplete' ? [0] : [0, 1],
                relation: relation === 'incomplete' ? 'independent' : relation,
                reason: 'Compared conditions'
              }
            ]
          }),
          finishReason: 'stop'
        }
      })
      const extraction = extractContextCandidates(
        { messages, hash: 'recipes' },
        [],
        new AbortController().signal,
        () => undefined
      )
      if (relation === 'incomplete') {
        await expect(extraction).rejects.toMatchObject({ reason: 'output' })
        return
      }
      const result = await extraction
      expect(result.candidates.map(({ text }) => text)).toEqual(relation === 'duplicate' ? texts.slice(0, 1) : texts)
    }
  )

  it.each(['subject', 'scope', 'kind', 'action', 'conditions', 'time', 'references', 'singleton'])(
    'retains original candidates and unrelated facts when a duplicate merge fails: %s',
    async (mismatch) => {
      const messages = ['I practice tennis.', 'I hope to reach the quarterfinals.', 'My 5K best is 27:12.'].map(
        (text, id) => ({ id: String(id), role: 'user', version: 'v1', createdAt: id, text: text + 'x'.repeat(7000) })
      )
      const originals: ReturnType<typeof candidateReply>['candidates'] = []
      let batch = 0
      generate.mockImplementation(async (input) => {
        const prompt = JSON.parse(input.prompt!)
        if (prompt.messages) {
          const message = prompt.messages[0]
          const candidate = {
            ...candidateReply(input).candidates[0],
            text: batch === 0 ? 'I practice tennis.' : 'I train at tennis.',
            subject: 'user',
            scope: 'personal',
            kind: 'personal_fact',
            conditions: '',
            time: '',
            evidence: [{ messageId: message.id, quote: message.text.slice(0, 20) }]
          }
          if (batch++ === 1) {
            if (mismatch === 'scope') candidate.scope = 'project'
            else if (mismatch === 'kind') candidate.kind = 'decision'
            else if (mismatch === 'action') candidate.action = 'omit'
            else if (['subject', 'conditions', 'time'].includes(mismatch))
              Object.assign(candidate, { [mismatch]: 'different' })
          }
          if (mismatch === 'references') {
            candidate.evidence = Array.from({ length: 7 }, (_, index) => ({
              messageId: message.id,
              quote: message.text.slice(0, 20 + index)
            }))
          }
          const reply = [candidate]
          if (batch === 2)
            reply.push({
              ...candidate,
              text: 'My 5K best is 27:12.',
              scope: 'personal',
              action: 'add',
              evidence: [{ messageId: '2', quote: 'My 5K best is 27:12.' }]
            })
          originals.push(
            ...reply.map((item) => ({
              ...item,
              action: item.scope === 'project' ? 'out_of_scope' : item.action,
              evidence: item.evidence.map((e) => ({ ...e, version: 'v1' }))
            }))
          )
          return {
            text: JSON.stringify({ outcome: 'candidates', reason: 'Useful facts', candidates: reply }),
            finishReason: 'stop'
          }
        }
        if (!['references', 'singleton'].includes(mismatch)) {
          expect(prompt.duplicateGroups.some((ids: number[]) => ids.includes(0) && ids.includes(1))).toBe(false)
        } else expect(prompt.duplicateGroups).toContainEqual([0, 1, 2])
        return {
          text: JSON.stringify({
            groups:
              mismatch === 'singleton'
                ? [
                    { ids: [0], relation: 'duplicate', reason: 'Invalid singleton' },
                    { ids: [1, 2], relation: 'independent', reason: 'Distinct facts' }
                  ]
                : [
                    { ids: [0, 1], relation: 'duplicate', reason: 'Equivalent tennis facts' },
                    { ids: [2], relation: 'independent', reason: 'Running record' }
                  ]
          }),
          finishReason: 'stop'
        }
      })
      const result = await extractContextCandidates(
        { messages, hash: 'fixture' },
        [],
        new AbortController().signal,
        () => undefined
      )
      expect(result.candidates).toEqual(originals)
      expect(result.saveBlocked).toBe('forgetting_protection_required')
    }
  )

  it.each(['save', 'edit-context', 'topic-change', 'conflict', 'exists', 'capacity'] as const)(
    'runs continuous-context extraction through the real queue and store: %s',
    async (scenario) => {
      const { chat, range } = previewFixture('我每周三晚上游泳。', '这个安排从三月开始，出差时暂停。')
      chat.emit()
      dbh.db
        .update(topicTable)
        .set({ activeNodeId: range.source.responseId })
        .where(eq(topicTable.id, chat.topicId))
        .run()
      await save(scenario === 'capacity' ? 'x'.repeat(24990) : 'Existing entry.\n')
      await save('Related old fact.', '.memories/facts.md')
      const original = (await session.read('MEMORY.md')).content
      generate.mockImplementationOnce(async (input) => {
        const prompt = JSON.parse(input.prompt!)
        expect(prompt.messages.map((m: { id: string }) => m.id)).toEqual([
          chat.user.id,
          chat.response.id,
          dbh.db.select().from(messageTable).where(eq(messageTable.id, range.source.responseId)).get()!.parentId,
          range.source.responseId
        ])
        expect(prompt.existingMemory).toContainEqual({ path: '.memories/facts.md', content: 'Related old fact.' })
        const candidate = {
          ...candidateReply(input).candidates[0],
          subject: '用户',
          scope: 'personal',
          kind: 'personal_fact',
          conditions: '出差时暂停',
          time: '三月开始',
          text: '从三月开始，每周三晚上游泳，出差时暂停。',
          action: scenario === 'conflict' || scenario === 'exists' ? scenario : 'add',
          existing:
            scenario === 'conflict' || scenario === 'exists'
              ? [{ path: '.memories/facts.md', quote: 'Related old fact.' }]
              : []
        }
        if (scenario === 'edit-context')
          dbh.db
            .update(messageTable)
            .set({ data: { parts: [{ type: 'text', text: 'Edited previous turn' }] } })
            .where(eq(messageTable.id, chat.user.id))
            .run()
        if (scenario === 'topic-change') await save('Changed related fact.', '.memories/facts.md')
        return {
          text: JSON.stringify({ outcome: 'candidates', reason: 'Cross-turn fact', candidates: [candidate] }),
          finishReason: 'stop'
        }
      })
      chats.fire({
        topicId: chat.topicId,
        turnId: range.source.responseId,
        completedAt: Date.now(),
        memoryResponseIds: [range.source.responseId]
      })
      if (['edit-context', 'topic-change', 'capacity'].includes(scenario)) {
        await expect(flushExtraction()).rejects.toBeInstanceOf(Error)
        expect((await session.read('MEMORY.md')).content).toBe(original)
      } else {
        const added = scenario === 'save'
        expect(await flushExtraction()).toMatchObject({
          saved: Number(added),
          outcomes: [added ? 'add' : scenario]
        })
        const saved = (await session.read('MEMORY.md')).content
        if (added) {
          expect(saved).toContain(original + '- "从三月开始，每周三晚上游泳，出差时暂停。')
          expect(saved).toContain(`表述日期：${new Date(chat.user.createdAt).toISOString().slice(0, 10)}`)
        } else expect(saved).toBe(original)
        if (added) {
          const reader = memory.open({ scope, assertAuthorized: () => undefined })
          expect((await reader.entry()).content).toContain('每周三晚上游泳，出差时暂停')
          reader.dispose()
        }
      }
    }
  )

  it('marks bounded context as incomplete and never crosses the generation boundary', async () => {
    const { chat, range } = previewFixture()
    dbh.db.update(messageTable).set({ createdAt: 1 }).where(eq(messageTable.id, chat.user.id)).run()
    generate.mockImplementationOnce(async (input) => {
      const prompt = JSON.parse(input.prompt!)
      expect(prompt.leftContextIncomplete).toBe(true)
      expect(prompt.messages).toHaveLength(2)
      expect(prompt.messages[0].text).toContain('以后本机')
      return {
        text: JSON.stringify({ outcome: 'insufficient', reason: 'Missing antecedent', candidates: [] }),
        finishReason: 'stop'
      }
    })
    chats.fire({
      topicId: chat.topicId,
      turnId: range.source.responseId,
      completedAt: Date.now(),
      memoryResponseIds: [range.source.responseId]
    })
    expect(await flushExtraction()).toMatchObject({ saved: 0, batches: [{ outcome: 'insufficient' }] })
    expect((await session.read('MEMORY.md')).content ?? '').toBe('')
  })

  it('extracts authorized new user evidence with organization off, preserves facts, and recovers the actual append', async () => {
    await save('Existing fact with an exception.\n')
    await application.get('PreferenceService').set('feature.memory.dreaming.enabled', false)
    const chat = conversation()
    generate.mockImplementationOnce(async () => ({
      text: automaticReply(),
      finishReason: 'stop'
    }))
    chat.emit()
    expect(await flushExtraction()).toMatchObject({ extracted: 1 })
    expect((await session.read('MEMORY.md')).content).toBe(
      'Existing fact with an exception.\n- "I prefer concise answers."\n'
    )
    expect(generate.mock.calls[0][0]).toMatchObject({
      disableTools: true,
      contextOwner: 'caller',
      requestOptions: { maxRetries: 0 },
      callOverrides: { maxOutputTokens: 4096 }
    })
    expect(JSON.parse(generate.mock.calls[0][0].prompt!)).toMatchObject({
      messages: [
        { id: chat.user.id, text: 'Please remember: I prefer concise answers.' },
        { id: chat.response.id, role: 'assistant' }
      ],
      existingMemory: [{ path: 'MEMORY.md', content: 'Existing fact with an exception.\n' }]
    })
    expect(JSON.stringify(dbh.db.select().from(appStateTable).all())).not.toContain('concise answers')
    chat.emit()
    expect(await flushExtraction()).toEqual({ idle: true })
    const recovery = await session.previewRecovery()
    await session.recover(recovery!.token, approve)
    expect((await session.read('MEMORY.md')).content).toBe('Existing fact with an exception.\n')
  })

  it.each(['queued', 'running'] as const)(
    'keeps extraction after a title-only topic update while %s',
    async (stage) => {
      await application.get('PreferenceService').set('feature.memory.dreaming.enabled', false)
      const chat = conversation()
      const rename = () => {
        vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 100)
        topicService.update(chat.topicId, { name: 'Generated title', isNameManuallyEdited: false })
      }
      generate.mockImplementationOnce(async () => {
        if (stage === 'running') rename()
        return {
          text: automaticReply(),
          finishReason: 'stop'
        }
      })
      chat.emit()
      if (stage === 'queued') rename()
      expect(await flushExtraction()).toMatchObject({ extracted: 1 })
      expect((await session.read('MEMORY.md')).content).toBe('- "I prefer concise answers."\n')
      chat.emit()
      expect(await flushExtraction()).toEqual({ idle: true })
    }
  )

  it.each(['owner', 'move', 'delete'] as const)(
    'discards queued extraction after topic %s and restoration',
    async (action) => {
      await application.get('PreferenceService').set('feature.memory.dreaming.enabled', false)
      const chat = conversation()
      const other = conversation()
      chat.emit()
      if (action === 'owner') {
        topicService.update(chat.topicId, { assistantId: null })
        topicService.update(chat.topicId, { assistantId: chat.assistantId })
      } else if (action === 'move') {
        topicService.move(chat.topicId, { assistantId: other.assistantId, order: { position: 'first' } })
        topicService.move(chat.topicId, { assistantId: chat.assistantId, order: { position: 'first' } })
      } else {
        topicService.delete(chat.topicId)
        topicService.restore(chat.topicId)
      }
      chat.emit()
      expect(await flushExtraction()).toEqual({ idle: true })
      expect(generate).not.toHaveBeenCalled()
      other.emit()
      generate.mockImplementationOnce(async () => ({
        text: automaticReply(),
        finishReason: 'stop'
      }))
      expect(await flushExtraction()).toMatchObject({ extracted: 1 })
    }
  )

  it.each([
    'edit',
    'delete-user',
    'delete-response',
    'delete-topic',
    'owner',
    'owner-roundtrip',
    'topic-restore',
    'access-off-on',
    'parent-off-on',
    'clear',
    'recovery',
    'cancel',
    'foreground'
  ] as const)('rejects delayed extraction after %s', async (action) => {
    await save('Original fact')
    const chat = conversation()
    const response = Promise.withResolvers<{ text: string; finishReason: string }>()
    const started = Promise.withResolvers<void>()
    generate.mockImplementationOnce(() => {
      started.resolve()
      return response.promise
    })
    chat.emit()
    const outcome = flushExtraction().catch((error: unknown) => error)
    await started.promise
    if (action === 'edit')
      dbh.db
        .update(messageTable)
        .set({ data: { parts: [{ type: 'text', text: 'Changed source' }] } })
        .where(eq(messageTable.id, chat.user.id))
        .run()
    if (action === 'delete-user') dbh.db.delete(messageTable).where(eq(messageTable.id, chat.user.id)).run()
    if (action === 'delete-response') dbh.db.delete(messageTable).where(eq(messageTable.id, chat.response.id)).run()
    if (action === 'delete-topic') dbh.db.delete(topicTable).where(eq(topicTable.id, chat.topicId)).run()
    if (action === 'owner')
      dbh.db.update(topicTable).set({ assistantId: null }).where(eq(topicTable.id, chat.topicId)).run()
    if (action === 'owner-roundtrip') {
      topicService.update(chat.topicId, { assistantId: null })
      topicService.update(chat.topicId, { assistantId: chat.assistantId })
    }
    if (action === 'topic-restore') {
      topicService.delete(chat.topicId)
      topicService.restore(chat.topicId)
    }
    if (action === 'access-off-on') {
      assistantDataService.update(chat.assistantId, { settings: { enableSharedMemory: false } })
      assistantDataService.update(chat.assistantId, { settings: { enableSharedMemory: true } })
    }
    if (action === 'parent-off-on') {
      await application.get('PreferenceService').set('feature.memory.generation.enabled', false)
      await application.get('PreferenceService').set('feature.memory.generation.enabled', true)
    }
    if (action === 'clear') await session.clear((await session.previewClear()).token, approve)
    if (action === 'recovery') await session.recover((await session.previewRecovery())!.token, approve)
    if (action === 'cancel') dreaming.cancel(scope)
    if (action === 'foreground') busy.mockReturnValue(true)
    response.resolve({
      text: automaticReply(),
      finishReason: 'stop'
    })
    expect(await outcome).toBeInstanceOf(Error)
    expect((await session.read('MEMORY.md')).content).not.toContain('concise answers')
  })

  it.each(['unsupported', 'oversized', 'invalid-json', 'truncated', 'missing-kind', 'unknown-kind'] as const)(
    'retains memory when extraction output is %s',
    async (kind) => {
      await save('Original fact')
      conversation().emit()
      generate.mockImplementationOnce(async () => {
        const result = JSON.parse(automaticReply())
        if (kind === 'unsupported') result.candidates[0].evidence[0].quote = 'Assistant-only unsupported claim'
        if (kind === 'oversized') result.candidates[0].text = 'x'.repeat(1001)
        if (kind === 'missing-kind') delete result.candidates[0].kind
        if (kind === 'unknown-kind') result.candidates[0].kind = 'global'
        return {
          text: kind === 'invalid-json' ? 'no' : JSON.stringify(result),
          finishReason: kind === 'truncated' ? 'length' : 'stop'
        }
      })
      await expect(flushExtraction()).rejects.toMatchObject({ reason: 'output' })
      expect((await session.read('MEMORY.md')).content).toBe('Original fact')
      expect(dreaming.status(scope).lastResult).toMatchObject({ outcome: 'failed', reason: 'output' })
    }
  )

  it('appends personal candidates without promoting project, customer, or uncertain facts', async () => {
    await save('Existing preference.\n')
    const candidates = [
      { kind: 'preference', quote: 'I prefer concise answers, except when debugging.' },
      { kind: 'experience', quote: 'I completed a charity run.' },
      { kind: 'project', quote: 'Project Blue uses Java 21.' },
      { kind: 'customer', quote: 'Customer A requires a December release.' },
      { kind: 'uncertain', quote: 'This might describe me or the customer.' }
    ]
    conversation(true, candidates.map(({ quote }) => quote).join(' ')).emit()
    generate.mockImplementationOnce(async () => ({ text: automaticReply(candidates), finishReason: 'stop' }))
    expect(await flushExtraction()).toMatchObject({ extracted: 1 })
    expect((await session.read('MEMORY.md')).content).toBe(
      'Existing preference.\n- "I prefer concise answers, except when debugging."\n- "I completed a charity run."\n'
    )
  })

  it.each(['project', 'customer', 'uncertain'] as const)(
    'does not save a %s-only extraction or create a recovery batch',
    async (kind) => {
      await save('Existing preference.\n')
      const before = await session.previewRecovery()
      const quote = 'Project Blue uses Java 21.'
      conversation(true, `Please remember: ${quote}`).emit()
      generate.mockImplementationOnce(async () => ({ text: automaticReply([{ kind, quote }]), finishReason: 'stop' }))
      expect(await flushExtraction()).toMatchObject({ extracted: 0 })
      expect((await session.read('MEMORY.md')).content).toBe('Existing preference.\n')
      expect((await session.previewRecovery())?.batchId).toBe(before?.batchId)
    }
  )

  it('undoes only the latest automatic extraction after clearing shared memory', async () => {
    await save('Forgotten preference')
    await session.clear((await session.previewClear()).token, approve)
    const file = application.getPath('feature.memory.data', 'MEMORY.md')
    const versions: string[] = []
    for (const quote of ['I prefer short answers.', 'I prefer numbered lists.']) {
      batchConversation(8, quote)
      generate.mockImplementationOnce(async () => ({
        text: automaticReply([{ kind: 'preference', quote }]),
        finishReason: 'stop'
      }))
      expect(await dreaming.execute(job())).toMatchObject({ saved: 1 })
      versions.push(await readFile(file, 'utf8'))
      expect(versions.at(-1)).toContain(quote)
    }
    const preview = await session.previewRecovery()
    expect(preview!.files).toMatchObject([{ path: 'MEMORY.md', conflict: false }])
    expect((await session.recover(preview!.token, approve)).error).toBeUndefined()
    expect(await readFile(file, 'utf8')).toBe(versions[0])
    const reverse = await session.previewRecovery()
    expect(reverse!.files).toMatchObject([{ path: 'MEMORY.md', conflict: false }])
    expect((await session.recover(reverse!.token, approve)).error).toBeUndefined()
    expect(await readFile(file, 'utf8')).toBe(versions[1])
    expect(versions[0]).not.toContain('Forgotten preference')
  })

  it('does not backfill historical, disabled or cleared work but resumes pending work after restart', async () => {
    await application.get('PreferenceService').set('feature.memory.dreaming.enabled', false)
    const old = conversation()
    dbh.db.update(messageTable).set({ createdAt: 1 }).where(eq(messageTable.id, old.user.id)).run()
    old.emit()
    conversation(false).emit()
    const pending = conversation()
    pending.emit()
    await save('Old private fact')
    await session.clear((await session.previewClear()).token, approve)
    pending.emit()
    expect(await flushExtraction()).toEqual({ idle: true })
    const afterClear = conversation()
    afterClear.emit()
    await dreaming._doStop()
    BaseService.resetInstances()
    dreaming = new MemoryDreamingService()
    await dreaming._doInit()
    afterClear.emit()
    generate.mockImplementation(async () => ({ text: automaticReply(), finishReason: 'stop' }))
    expect(await flushExtraction()).toMatchObject({ saved: 1 })
    expect(generate).toHaveBeenCalledTimes(1)
  })

  it('does not cancel extraction when only the organization child is switched off', async () => {
    conversation().emit()
    const response = Promise.withResolvers<{ text: string; finishReason: string }>()
    generate.mockImplementationOnce(() => response.promise)
    const outcome = flushExtraction()
    await vi.waitFor(() => expect(generate).toHaveBeenCalledTimes(1))
    await application.get('PreferenceService').set('feature.memory.dreaming.enabled', false)
    response.resolve({
      text: automaticReply(),
      finishReason: 'stop'
    })
    expect(await outcome).toMatchObject({ extracted: 1 })
  })

  it.each([
    'desktop',
    'preview',
    'preview-unrelated-response',
    'renamed-queued',
    'reassigned-queued',
    'configured-queued',
    'renamed-running',
    'restored-queued',
    'restored-running',
    'channel',
    'background',
    'headless',
    'failed',
    'disabled'
  ] as const)('enforces %s agent source eligibility', async (kind) => {
    await application.get('PreferenceService').set('feature.memory.dreaming.enabled', false)
    const agentId = randomUUID(),
      sessionId = randomUUID(),
      workspaceId = randomUUID()
    dbh.db
      .insert(agentTable)
      .values({
        id: agentId,
        type: 'pi',
        name: 'Agent',
        instructions: '',
        orderKey: 'a0',
        configuration: { shared_memory_enabled: kind !== 'disabled' }
      })
      .run()
    dbh.db.insert(agentWorkspaceTable).values({ id: workspaceId, name: 'W', path: '/workspace', orderKey: 'a0' }).run()
    dbh.db
      .insert(agentSessionTable)
      .values({
        id: sessionId,
        agentId,
        workspaceId,
        name: 'S',
        orderKey: 'a0',
        type: kind === 'background' ? 'background' : 'conversation'
      })
      .run()
    if (kind === 'channel') {
      const channelId = randomUUID()
      dbh.db
        .insert(agentChannelTable)
        .values({ id: channelId, name: 'C', type: 'telegram', agentId, workspace: { type: 'system' }, config: {} })
        .run()
      dbh.db.insert(agentChannelSessionTable).values({ sessionId, channelId }).run()
    }
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 100)
    const rootId = ensureAgentSessionRootTx(dbh.db, sessionId)
    const userId = randomUUID()
    const responseId = randomUUID()
    const parts = [{ type: 'text' as const, text: 'I prefer concise answers.' }]
    insertAgentSessionMessages(dbh.db, [
      { id: userId, sessionId, parentId: rootId, role: 'user', status: 'success', data: { parts } },
      {
        id: responseId,
        sessionId,
        role: 'assistant',
        parentId: kind === 'preview-unrelated-response' ? rootId : userId,
        status: kind === 'failed' ? 'error' : 'success',
        data: { parts: [] },
        messageSnapshot: { id: agentId, name: 'Agent', model: { id: 'gpt-4o', name: 'Fixture', provider: 'fixture' } }
      }
    ])
    dbh.db.update(agentSessionTable).set({ activeNodeId: responseId }).where(eq(agentSessionTable.id, sessionId)).run()
    if (kind.startsWith('preview')) {
      dreaming.authorizeSubmission('agent', sessionId, agentId)?.(userId, parts)
      dreaming['captureExtraction']({ kind: 'agent', sessionId, userMessageId: userId, responseId })
      generate.mockImplementationOnce(async (input) => {
        const message = JSON.parse(input.prompt!).messages[0]
        return {
          finishReason: 'stop',
          text: JSON.stringify({
            outcome: 'candidates',
            reason: 'Explicit preference',
            candidates: [
              {
                text: 'The user prefers concise answers.',
                subject: 'user',
                scope: 'personal',
                kind: 'preference',
                conditions: '',
                time: '',
                usefulness: 'Choose answer length',
                action: 'add',
                reason: 'Explicit lasting preference',
                evidence: [{ messageId: message.id, quote: message.text }],
                existing: []
              }
            ]
          })
        }
      })
      const preview = dreaming.previewExtraction(
        {
          source: { kind: 'agent', sessionId, userMessageId: userId, responseId },
          fromMessageId: userId
        },
        () => undefined
      )
      if (kind === 'preview')
        await expect(preview).resolves.toMatchObject({ mode: 'preview', candidates: [{ action: 'add' }] })
      else await expect(preview).rejects.toMatchObject({ reason: 'unavailable' })
      expect((await session.read('MEMORY.md')).content ?? '').toBe('')
      return
    }
    const changeSession = () => {
      vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 100)
      if (kind.startsWith('renamed')) agentSessionService.update(sessionId, { name: 'Generated title' })
      if (kind === 'reassigned-queued') {
        const other = randomUUID()
        dbh.db
          .insert(agentTable)
          .values({ id: other, type: 'pi', name: 'Other', instructions: '', orderKey: 'a1' })
          .run()
        agentSessionService.update(sessionId, { agentId: other })
        agentSessionService.update(sessionId, { agentId })
      }
      if (kind === 'configured-queued')
        agentService.updateAgent(agentId, { name: 'Renamed agent', instructions: 'Be helpful.' })
      if (kind.startsWith('restored')) {
        agentSessionService.delete(sessionId)
        agentSessionService.restore(sessionId)
      }
    }
    generate.mockImplementationOnce(async () => {
      if (kind.endsWith('running')) changeSession()
      return {
        text: automaticReply(),
        finishReason: 'stop'
      }
    })
    if (kind !== 'headless') dreaming.authorizeSubmission('agent', sessionId, agentId)?.(userId, parts)
    agentTurns.fire({
      sessionId,
      assistantMessageId: responseId,
      status: 'success',
      boundary: 'turn',
      ...(kind === 'headless' ? {} : { memoryUserMessageId: userId })
    })
    if (kind.endsWith('queued')) changeSession()
    const eligible = kind === 'desktop' || kind.startsWith('renamed') || kind === 'configured-queued'
    if (kind === 'restored-running') await expect(flushExtraction()).rejects.toBeInstanceOf(Error)
    else expect(await flushExtraction()).toMatchObject(eligible ? { extracted: 1 } : { idle: true })
    expect((await session.read('MEMORY.md')).content ?? '').toBe(eligible ? '- "I prefer concise answers."\n' : '')
  })

  it('scans other scopes while the required entry is blocked and detects an external entry repair', async () => {
    dbh.db.update(userModelTable).set({ maxOutputTokens: 4096 }).run()
    const original = 'reason '.repeat(3000)
    await save(original)
    for (let index = 0; index < 10; index++) await save(`Topic ${index}`, '.memories/topic.md')
    await expect(dreaming.execute(job())).rejects.toMatchObject({ reason: 'budget' })

    const agentId = '00000000-0000-4000-8000-000000000001'
    const privateScope = { kind: 'private', agentId } as const
    dbh.db.insert(agentTable).values({ id: agentId, type: 'pi', name: 'A', instructions: '', orderKey: 'a0' }).run()
    const directory = path.join(fixture, 'feature.agents.data', agentId)
    await mkdir(directory, { recursive: true })
    await writeFile(path.join(directory, 'MEMORY.md'), 'Private fact')

    await dreaming.execute(job())
    expect(readDreamingState(privateScope).files['MEMORY.md'].observedHash).toBe(
      memoryFiles.memoryHash(Buffer.from('Private fact'))
    )
    expect((await session.read('MEMORY.md')).content).toBe(original)
    expect(readDreamingState(scope).files['.memories/topic.md'].changes).toBe(10)

    await writeFile(path.join(fixture, 'feature.memory.data', 'MEMORY.md'), 'Repaired entry')
    await dreaming.execute(job())
    await dreaming.execute(job())
    expect(readDreamingState(scope).files['.memories/topic.md']).toMatchObject({
      changes: 0,
      processedHash: (await session.read('.memories/topic.md')).hash
    })
    expect((await session.read('MEMORY.md')).content).toBe('Repaired entry')
  })

  it('counts only changed controlled writes and keeps the earliest pending time across recovery', async () => {
    await save('First fact')
    const initial = readDreamingState(scope).files['MEMORY.md']
    expect(initial).toMatchObject({ changes: 1, pendingSince: expect.any(Number) })
    await save('First fact')
    await save('Second fact')
    const recovery = await session.previewRecovery()
    await session.recover(recovery!.token, approve)
    expect((await session.read('MEMORY.md')).content).toBe('First fact')
    const file = readDreamingState(scope).files['MEMORY.md']
    expect(file.changes).toBe(2)
    expect(file.pendingSince).toBe(initial.pendingSince)
    expect(needsDreaming(file, initial.pendingSince! + 7 * 24 * 60 * 60_000)).toBe(true)
  })

  it('skips organization while disabled and persists automatic no-op progress without file bodies', async () => {
    await save('Keep this complete fact')
    await application.get('PreferenceService').set('feature.memory.dreaming.enabled', false)
    expect(await dreaming.execute(job())).toMatchObject({ idle: true })
    await application.get('PreferenceService').set('feature.memory.dreaming.enabled', true)
    advanceToOrganizationDeadline()
    expect(await dreaming.execute(job())).toMatchObject({ checked: 1, changed: 0 })
    expect((await session.read('MEMORY.md')).content).toBe('Keep this complete fact')
    expect(readDreamingState(scope).files['MEMORY.md']).toMatchObject({ changes: 0, processedAt: expect.any(Number) })
    expect(readDreamingState(scope).files['MEMORY.md'].pendingSince).toBeUndefined()
    expect(dreaming.status(scope).lastResult).toMatchObject({ outcome: 'completed', finishedAt: expect.any(Number) })
    expect(JSON.stringify(dbh.db.select().from(appStateTable).all())).not.toContain('Keep this complete fact')
  })

  it.each(['cancel', 'disable', 'foreground', 'external-edit', 'clear'] as const)(
    'does not publish delayed model output after %s',
    async (action) => {
      await save('Original fact')
      const response = Promise.withResolvers<{ text: string; finishReason: string }>()
      generate.mockImplementationOnce(() => response.promise)
      advanceToOrganizationDeadline()
      const outcome = dreaming.execute(job()).catch((error: unknown) => error)
      await vi.waitFor(() => expect(generate).toHaveBeenCalledTimes(1))
      if (action === 'cancel') dreaming.cancel(scope)
      if (action === 'disable') await application.get('PreferenceService').set('feature.memory.dreaming.enabled', false)
      if (action === 'foreground') busy.mockReturnValue(true)
      if (action === 'external-edit')
        await writeFile(path.join(fixture, 'feature.memory.data', 'MEMORY.md'), 'External edit')
      if (action === 'clear') await session.clear((await session.previewClear()).token, approve)
      const beforeResponse = await readFile(path.join(fixture, 'feature.memory.data', 'MEMORY.md'), 'utf8')
      if (action === 'clear') {
        expect(beforeResponse).not.toContain('Original fact')
        expect(parseMemoryEntries(beforeResponse).filter((part) => typeof part !== 'string')).toMatchObject([
          { status: 'forgotten', sources: [], text: '' }
        ])
      }
      response.resolve({
        text: '{"writes":[{"path":"MEMORY.md","content":"Stale model output"}],"deletes":[]}',
        finishReason: 'stop'
      })
      expect(await outcome).toBeInstanceOf(Error)
      expect(await readFile(path.join(fixture, 'feature.memory.data', 'MEMORY.md'), 'utf8')).toBe(
        action === 'external-edit' ? 'External edit' : action === 'clear' ? beforeResponse : 'Original fact'
      )
    }
  )

  it('allows automatic organization while chat generation is off', async () => {
    await application.get('PreferenceService').set('feature.memory.generation.enabled', false)
    for (let i = 0; i < 10; i++) await save(`Fact ${i}`)
    expect(await dreaming.execute(job())).toMatchObject({ checked: 1, changed: 0 })
    expect((await session.read('MEMORY.md')).content).toBe('Fact 9')
    expect(dreaming.status(scope).lastResult?.outcome).toBe('completed')
  })

  it('does not cancel in-flight organization when chat generation is disabled', async () => {
    await save('Original fact')
    const response = Promise.withResolvers<{ text: string; finishReason: string }>()
    generate.mockImplementationOnce(() => response.promise)
    advanceToOrganizationDeadline()
    const outcome = dreaming.execute(job())
    await vi.waitFor(() => expect(generate).toHaveBeenCalledTimes(1))
    await application.get('PreferenceService').set('feature.memory.generation.enabled', false)
    response.resolve({ text: '{"writes":[],"deletes":[]}', finishReason: 'stop' })
    expect(await outcome).toMatchObject({ checked: 1, changed: 0 })
    expect((await session.read('MEMORY.md')).content).toBe('Original fact')
  })

  it('keeps the last failed result after disabling organization instead of reporting idle as success', async () => {
    await save('A fact to retain')
    generate.mockResolvedValueOnce({ text: 'Invalid proposal', finishReason: 'stop' })
    advanceToOrganizationDeadline()
    await expect(dreaming.execute(job())).rejects.toMatchObject({ reason: 'output' })
    const failed = dreaming.status(scope).lastResult
    expect(failed).toMatchObject({ outcome: 'failed', reason: 'output', finishedAt: expect.any(Number) })
    await application.get('PreferenceService').set('feature.memory.dreaming.enabled', false)
    expect(dreaming.status(scope)).toMatchObject({ status: 'idle', lastResult: failed })
    await application.get('PreferenceService').set('feature.memory.dreaming.enabled', true)
    advanceToOrganizationDeadline()
    await dreaming.execute(job())
    expect(dreaming.status(scope).lastResult?.outcome).toBe('completed')
  })

  it('rejects deletion while another memory file still links to the source', async () => {
    await save('[Details](.memories/old.md)')
    await save('Fact with its exception', '.memories/old.md')
    generate.mockResolvedValueOnce({
      text: JSON.stringify({
        writes: [{ path: '.memories/new.md', content: 'Fact with its exception' }],
        deletes: [{ path: '.memories/old.md', transferTo: '.memories/new.md' }]
      }),
      finishReason: 'stop'
    })
    advanceToOrganizationDeadline()
    await expect(dreaming.execute(job())).rejects.toMatchObject({ reason: 'output' })
    expect((await session.read('.memories/old.md')).content).toBe('Fact with its exception')
    expect((await session.read('.memories/new.md')).content).toBeNull()
  })

  it.each(['MEMORY.md', '../outside.md', '.memories/old.md', '.memories/nested/new.md'])(
    'rejects invalid transfer destination %s before any write',
    async (transferTo) => {
      const original = 'Fact with its exception\n'
      await save('[Details](.memories/old.md)')
      await save(original, '.memories/old.md')
      generate.mockResolvedValueOnce({
        text: JSON.stringify({
          writes: [{ path: transferTo, content: original }],
          deletes: [{ path: '.memories/old.md', transferTo }]
        }),
        finishReason: 'stop'
      })
      advanceToOrganizationDeadline()
      await expect(dreaming.execute(job())).rejects.toMatchObject({ reason: 'output' })
      expect((await session.read('MEMORY.md')).content).toBe('[Details](.memories/old.md)')
      expect((await session.read('.memories/old.md')).content).toBe(original)
      expect(await session.list()).toEqual(['.memories/old.md', 'MEMORY.md'])
    }
  )

  it('rejects a rewritten transfer that omits part of the source', async () => {
    await save('[Details](.memories/old.md)')
    await save('Prefer concise answers, except when debugging.\n', '.memories/old.md')
    generate.mockResolvedValueOnce({
      text: JSON.stringify({
        writes: [
          { path: '.memories/new.md', content: 'Prefer concise answers.\n' },
          { path: 'MEMORY.md', content: '[Details](.memories/new.md)' }
        ],
        deletes: [{ path: '.memories/old.md', transferTo: '.memories/new.md' }]
      }),
      finishReason: 'stop'
    })
    advanceToOrganizationDeadline()
    await expect(dreaming.execute(job())).rejects.toMatchObject({ reason: 'output' })
    expect((await session.read('MEMORY.md')).content).toBe('[Details](.memories/old.md)')
    expect((await session.read('.memories/old.md')).content).toBe('Prefer concise answers, except when debugging.\n')
    expect((await session.read('.memories/new.md')).content).toBeNull()
  })

  it('writes the complete destination and updated link before removing the transferred topic', async () => {
    await save('[Details](.memories/old.md)')
    await save('Fact with its exception', '.memories/old.md')
    generate.mockResolvedValueOnce({
      text: JSON.stringify({
        writes: [
          { path: '.memories/new.md', content: 'Fact with its exception' },
          { path: 'MEMORY.md', content: '[Details](.memories/new.md)' }
        ],
        deletes: [{ path: '.memories/old.md', transferTo: '.memories/new.md' }]
      }),
      finishReason: 'stop'
    })
    advanceToOrganizationDeadline()
    expect(await dreaming.execute(job())).toMatchObject({ changed: 3, checked: 3 })
    expect((await session.read('MEMORY.md')).content).toBe('[Details](.memories/new.md)')
    expect((await session.read('.memories/new.md')).content).toBe('Fact with its exception')
    expect((await session.read('.memories/old.md')).content).toBeNull()
    expect(readDreamingState(scope).files['.memories/new.md'].changes).toBe(0)
    const recovery = await session.previewRecovery()
    await session.recover(recovery!.token, approve)
    expect((await session.read('MEMORY.md')).content).toBe('[Details](.memories/old.md)')
    expect((await session.read('.memories/old.md')).content).toBe('Fact with its exception')
    expect((await session.read('.memories/new.md')).content).toBeNull()
  })

  it('serializes extraction and organization even when a cancelled model ignores its signal', async () => {
    await save('Original fact')
    conversation().emit()
    const response = Promise.withResolvers<{ text: string; finishReason: string }>()
    generate.mockImplementationOnce(() => response.promise)
    const controller = new AbortController()
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 24 * 60 * 60_000)
    const first = dreaming.execute({ ...job(), signal: controller.signal }).catch((error: unknown) => error)
    await vi.waitFor(() => expect(generate).toHaveBeenCalledTimes(1))
    controller.abort()
    dreaming.cancel(scope)
    await save('Updated fact')
    advanceToOrganizationDeadline()
    const second = flushExtraction()
    await Promise.resolve()
    expect(generate).toHaveBeenCalledTimes(1)
    response.resolve({
      text: automaticReply(),
      finishReason: 'stop'
    })
    expect(await first).toBeInstanceOf(Error)
    expect(await second).toMatchObject({ checked: 1, changed: 0 })
    expect((await session.read('MEMORY.md')).content).toBe('Updated fact')
  })

  it('preserves the seven-day deadline when external content changes without inventing edits', () => {
    const state = readDreamingState(scope)
    const original = { path: 'MEMORY.md', content: 'First', hash: memoryFiles.memoryHash(Buffer.from('First')) }
    observeMemory(state, original, 1000)
    writeDreamingState(state)
    const restored = readDreamingState(scope)
    observeMemory(
      restored,
      { ...original, content: 'Second', hash: memoryFiles.memoryHash(Buffer.from('Second')) },
      2000
    )
    expect(restored.files['MEMORY.md']).toMatchObject({ changes: 0, pendingSince: 1000 })
    expect(needsDreaming(restored.files['MEMORY.md'], 1000 + 7 * 24 * 60 * 60_000)).toBe(true)
  })

  it('drops legacy queued manual requests on restart and preserves file progress', async () => {
    await save('Existing fact')
    const state = readDreamingState(scope)
    dbh.db
      .update(appStateTable)
      .set({
        value: { ...state, manual: true, manualAttempts: 1, manualBatch: ['MEMORY.md'], status: 'queued' }
      })
      .where(eq(appStateTable.key, 'memory:dreaming:shared'))
      .run()
    const previous = readDreamingState(scope).generation
    await dreaming._doStop()
    await dreaming._doInit()
    expect(readDreamingState(scope)).toMatchObject({
      generation: previous + 1,
      files: state.files,
      status: 'cancelled'
    })
  })
})
