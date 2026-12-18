import { lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall, type JsonObject } from '@earendil-works/pi-ai'
import { createRegistry, defineExtension, Harness } from '@earendil-works/pi-durable'
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node'
import { MemoryStorage } from '@earendil-works/pi-durable/storage/memory'
import { createCodingTools } from '@earendil-works/pi-durable/tools'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { guardWorkspaceFileTools } from './durableWorkspaceWrites'

describe('PA workspace conflicts through Pi Durable native tools', () => {
  let root: string
  let cwd: string
  let original: string
  let cleanups: (() => Promise<void>)[]
  const seconds = 1_700_000_000

  beforeEach(async () => {
    root = await realpath(await mkdtemp(path.join(tmpdir(), 'cherry-pa-native-writes-')))
    cwd = path.join(root, 'workspace')
    const real = path.join(cwd, 'real')
    await mkdir(real, { recursive: true })
    await symlink(real, path.join(cwd, 'alias'), 'junction')
    original = path.join(real, 'report.md')
    await writeFile(original, 'baseline')
    await utimes(original, seconds, seconds)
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
    const registry = createRegistry()
    const guard = guardWorkspaceFileTools(
      cwd,
      path.join(root, 'staging'),
      async () => {
        const id = active
        return id ? { deliveryId: id, isCurrent: () => active === id } : undefined
      },
      checkPath
    )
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

  it('serializes different PA roots that use two paths to the same file', async () => {
    const [first, second] = await Promise.all([start('one'), start('two')])
    await Promise.all([first.run('read', { path: 'real/report.md' }), second.run('read', { path: 'alias/report.md' })])
    const writes = await Promise.all([
      first.run('edit', { path: 'real/report.md', edits: [{ oldText: 'baseline', newText: 'first' }] }),
      second.run('write', { path: 'alias/report.md', content: 'second' })
    ])
    const winner = writes.findIndex((result) => result.isError === false)
    expect(winner).toBeGreaterThanOrEqual(0)
    expect(writes.filter((result) => result.isError)).toHaveLength(1)
    expect(JSON.stringify(writes[1 - winner])).toMatch(/changed since it was read/i)
    await expect(readFile(original, 'utf8')).resolves.toBe(['first', 'second'][winner])
    expect((await lstat(path.join(cwd, 'alias'))).isSymbolicLink()).toBe(true)
  })

  it('retains an external same-size edit with restored mtime and uses an explicit new path', async () => {
    const worker = await start('worker')
    expect((await worker.run('read', { path: 'alias/report.md' })).isError).toBe(false)
    await writeFile(original, 'external')
    await utimes(original, seconds, seconds)
    const conflict = await worker.run('write', { path: 'real/report.md', content: 'candidate' })
    expect({ conflict: conflict.isError, contents: await readFile(original, 'utf8') }).toEqual({
      conflict: true,
      contents: 'external'
    })
    expect(JSON.stringify(conflict)).toMatch(/changed since it was read/i)
    await expect(readFile(path.join(cwd, 'separate', 'candidate.md'))).rejects.toMatchObject({ code: 'ENOENT' })

    expect((await worker.run('write', { path: 'separate/candidate.md', content: 'candidate' })).isError).toBe(false)
    expect((await worker.run('write', { path: 'separate/candidate.md', content: 'would overwrite' })).isError).toBe(
      true
    )
    await expect(readFile(path.join(cwd, 'separate', 'candidate.md'), 'utf8')).resolves.toBe('candidate')
    await expect(readFile(original, 'utf8')).resolves.toBe('external')
  })

  it('rejects a replaced symlink target and a second delivery without an authorized read', async () => {
    const worker = await start('old')
    expect((await worker.run('read', { path: 'alias/report.md' })).isError).toBe(false)
    const other = path.join(cwd, 'other')
    await mkdir(other)
    await writeFile(path.join(other, 'report.md'), 'baseline')
    await rm(path.join(cwd, 'alias'))
    await symlink(other, path.join(cwd, 'alias'), 'junction')
    expect((await worker.run('write', { path: 'alias/report.md', content: 'different' })).isError).toBe(true)
    worker.select('new')
    expect((await worker.run('write', { path: 'real/report.md', content: 'different' })).isError).toBe(true)
    await expect(readFile(original, 'utf8')).resolves.toBe('baseline')
    await expect(readFile(path.join(other, 'report.md'), 'utf8')).resolves.toBe('baseline')
  })

  it('checks the live delivery again immediately before committing bytes', async () => {
    let checks = 0
    const worker = await start('revocable', async () => {
      if (++checks === 2) revoke()
    })
    const revoke = () => worker.select(undefined)
    await worker.run('read', { path: 'real/report.md' })
    expect((await worker.run('write', { path: 'real/report.md', content: 'late' })).isError).toBe(true)
    await expect(readFile(original, 'utf8')).resolves.toBe('baseline')
  })

  it('publishes a requested new path once when two workers try to create it', async () => {
    const [first, second] = await Promise.all([start('one'), start('two')])
    const target = 'new/only-one.md'
    const contents = ['first', 'second']
    const writes = await Promise.all([
      first.run('write', { path: target, content: contents[0] }),
      second.run('write', { path: target, content: contents[1] })
    ])
    expect(writes.filter((result) => result.isError)).toHaveLength(1)
    const winner = writes.findIndex((result) => result.isError === false)
    await expect(readFile(path.join(cwd, target), 'utf8')).resolves.toBe(contents[winner])
  })

  it('preserves an ordinary Pi overwrite without a preceding read', async () => {
    const ordinary = await start(undefined)
    expect((await ordinary.run('write', { path: 'real/report.md', content: 'ordinary' })).isError).toBe(false)
    await expect(readFile(original, 'utf8')).resolves.toBe('ordinary')
  })
})
