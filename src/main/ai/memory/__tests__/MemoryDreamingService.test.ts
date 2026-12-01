import { mkdir, mkdtemp, readFile, readdir, rmdir, unlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { agentTable } from '@data/db/schemas/agent'
import { appStateTable } from '@data/db/schemas/appState'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { loggerService } from '@logger'
import type { AiService } from '@main/ai/AiService'
import type { JobContext } from '@main/core/job/types'
import { BaseService } from '@main/core/lifecycle'

import { MemoryDreamingService } from '../MemoryDreamingService'
import { needsDreaming, observeMemory, readDreamingState, writeDreamingState } from '../memoryDreamingState'
import { parseMemoryEntries } from '../memoryEntries'
import { memoryHash } from '../memoryFiles'
import { MemoryService, type MemorySession } from '../MemoryService'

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
    MockApplicationUtils.setService('AgentSessionRuntimeService', { hasBusySessions: busy })
    MockApplicationUtils.setService('AiStreamManager', { listActiveWork: () => [] })
    await memory._doInit()
    await dreaming._doInit()
    session = memory.open({ scope, assertAuthorized: () => undefined })
  })

  afterEach(async () => {
    await dreaming._doStop()
    session.dispose()
    await memory._doStop()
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
      observedHash: memoryHash(Buffer.from('New fact')),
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
      memoryHash(Buffer.from('Private fact'))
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

  it('preserves the seven-day deadline when external content changes without inventing edits', () => {
    const state = readDreamingState(scope)
    const original = { path: 'MEMORY.md', content: 'First', hash: memoryHash(Buffer.from('First')) }
    observeMemory(state, original, 1000)
    writeDreamingState(state)
    const restored = readDreamingState(scope)
    observeMemory(restored, { ...original, content: 'Second', hash: memoryHash(Buffer.from('Second')) }, 2000)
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
