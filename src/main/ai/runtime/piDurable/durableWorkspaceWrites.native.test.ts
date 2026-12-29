import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall, type JsonObject } from '@earendil-works/pi-ai'
import { createRegistry, defineExtension, Harness } from '@earendil-works/pi-durable'
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node'
import { MemoryStorage } from '@earendil-works/pi-durable/storage/memory'
import { createCodingTools } from '@earendil-works/pi-durable/tools'
import { gate } from '@test-helpers/piTestSupport'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { guardWorkspaceFileTools, isWorkspaceFileTool, resolveWorkspaceWriteTarget } from './durableWorkspaceWrites'

describe('PA workspace writes through Pi Durable native tools', () => {
  let root: string
  let cwd: string
  let original: string
  let cleanups: (() => Promise<void>)[]

  beforeEach(async () => {
    root = await realpath(await mkdtemp(path.join(tmpdir(), 'cherry-pa-native-writes-')))
    cwd = path.join(root, 'workspace')
    await mkdir(cwd)
    original = path.join(cwd, 'report.md')
    await writeFile(original, 'baseline')
    cleanups = []
  })
  afterEach(async () => {
    await Promise.all(cleanups.map((close) => close()))
    await rm(root, { recursive: true, force: true })
  })

  async function start(
    deliveryId: string | undefined,
    checkPath: (requested: string, physical: string) => Promise<void> = async () => {}
  ) {
    const env = new NodeExecutionEnv({ cwd })
    const coding = createCodingTools()
    let active = deliveryId
    let writeTarget: string | undefined
    const registry = createRegistry()
    const guard = guardWorkspaceFileTools(async () => {
      const id = active
      return id ? { writeTarget, isCurrent: () => active === id } : undefined
    }, checkPath)
    registry.install(defineExtension({ ...coding, tools: coding.tools?.map(guard) }))
    const fake = fauxProvider({ tokensPerSecond: 100_000 })
    const models = createModels()
    models.setProvider(fake.provider)
    const harness = await Harness.open(new MemoryStorage(), { registry, models, env: () => env }, BACKGROUND_CONTEXT)
    cleanups.push(() => harness.close(BACKGROUND_CONTEXT))
    const conversation = await harness.createConversation(
      { ownership: { kind: 'ownerless' }, agent: { model: { provider: 'faux', modelId: 'faux-1' } } },
      BACKGROUND_CONTEXT
    )
    let seq = 0
    return {
      select(delivery: string | undefined) {
        active = delivery
      },
      async run(name: string, args: JsonObject) {
        writeTarget =
          active && name !== 'read' ? await resolveWorkspaceWriteTarget(args.path, env, BACKGROUND_CONTEXT) : undefined
        const id = String(++seq)
        fake.setResponses([
          fauxAssistantMessage(fauxToolCall(name, args), { stopReason: 'toolUse' }),
          fauxAssistantMessage('Done.')
        ])
        const submission = await conversation.submit(
          { type: 'input', content: 'Run the next tool', requestId: id },
          BACKGROUND_CONTEXT
        )
        harness.resume()
        await submission.wait(BACKGROUND_CONTEXT)
        const entries = await conversation.entries({ order: 'ascending' }, 100, undefined, BACKGROUND_CONTEXT)
        const calls = entries.items.flatMap(({ model }) => model ?? [])
        const result = calls.findLast((message) => message.role === 'toolResult' && message.toolName === name)
        if (!result || result.role !== 'toolResult')
          throw new Error(`Pi did not execute ${name}: ${JSON.stringify(calls)}`)
        return result
      }
    }
  }

  it('matches edit against the current file even if the worker read an older version', async () => {
    const worker = await start('worker')
    expect((await worker.run('read', { path: 'report.md' })).isError).toBe(false)
    await writeFile(original, 'external')
    const edit = (oldText: string) =>
      worker.run('edit', { path: 'report.md', edits: [{ oldText, newText: 'updated' }] })
    expect((await edit('baseline')).isError).toBe(true)
    await expect(readFile(original, 'utf8')).resolves.toBe('external')
    expect((await edit('external')).isError).toBe(false)
    await expect(readFile(original, 'utf8')).resolves.toBe('updated')
  })

  it('lets a second worker overwrite a newly created file without an intervening read', async () => {
    const [first, second] = await Promise.all([start('one'), start('two')])
    const target = 'new/report.md'
    expect((await first.run('write', { path: '@' + target, content: 'first' })).isError).toBe(false)
    expect((await second.run('write', { path: target, content: 'second' })).isError).toBe(false)
    await expect(readFile(path.join(cwd, target), 'utf8')).resolves.toBe('second')
  })

  it.each(['delivery revoked', 'workspace replaced'] as const)(
    'rejects a queued write with its %s during the path check',
    async (change) => {
      const check = gate()
      const worker = await start('revocable', () => check.wait(undefined))
      const target = 'result.md'
      const previous = path.join(root, 'previous')
      const writing = worker.run('write', { path: target, content: 'late' })
      try {
        await expect(Promise.race([check.reached, writing])).resolves.toBeUndefined()
        if (change === 'delivery revoked') worker.select(undefined)
        else {
          await rename(cwd, previous)
          await mkdir(cwd)
        }
      } finally {
        check.open()
      }
      expect((await writing).isError).toBe(true)
      await expect(readFile(path.join(cwd, target))).rejects.toMatchObject({ code: 'ENOENT' })
      if (change === 'workspace replaced')
        await expect(readFile(path.join(previous, target))).rejects.toMatchObject({ code: 'ENOENT' })
    }
  )

  it('rejects a redirected directory alias during the path check without changing either target', async () => {
    const alias = path.join(cwd, 'alias')
    const first = path.join(cwd, 'first')
    const second = path.join(cwd, 'second')
    await mkdir(first)
    await mkdir(second)
    await writeFile(path.join(first, 'report.md'), 'first')
    await writeFile(path.join(second, 'report.md'), 'second')
    await symlink(first, alias, 'junction')
    const worker = await start('worker', async () => {
      await rm(alias)
      await symlink(second, alias, 'junction')
    })
    const result = await worker.run('write', { path: 'alias/report.md', content: 'late' })
    expect(result.isError).toBe(true)
    expect(JSON.stringify(result.content)).toMatch(/(?:path|target) changed/i)
    await expect(readFile(path.join(first, 'report.md'), 'utf8')).resolves.toBe('first')
    await expect(readFile(path.join(second, 'report.md'), 'utf8')).resolves.toBe('second')
  })

  it('preserves an ordinary Pi overwrite without a preceding read', async () => {
    const ordinary = await start(undefined)
    expect((await ordinary.run('write', { path: 'report.md', content: 'ordinary' })).isError).toBe(false)
    await expect(readFile(original, 'utf8')).resolves.toBe('ordinary')
  })

  it('guards only mutating workspace file tools and leaves native read on Cherry baseline', () => {
    expect(isWorkspaceFileTool('read')).toBe(false)
    expect(isWorkspaceFileTool('edit')).toBe(true)
    expect(isWorkspaceFileTool('write')).toBe(true)
  })
})
