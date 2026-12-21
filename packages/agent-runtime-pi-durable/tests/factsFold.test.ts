import { isDeepStrictEqual } from 'node:util'

import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context'
import type { ConversationId, Tx } from '@earendil-works/pi-durable'
import { afterAll, describe, expect, it } from 'vitest'

import { ensureReport } from '../src/behavior/core/driver/jobs'
import type { Key } from '../src/behavior/core/keys'
import { DurableFolds, pages, readFacts, threadId, type HistoryFold } from '../src/behavior/history'
import { countingTx, openDurableHarness, type ReadCounts } from './behaviorHarness'
import { harnessContract } from './contract/cases'
import {
  assistantTexts,
  callTool,
  holds,
  key,
  latch,
  message,
  read,
  reply,
  spawnBackground,
  step,
  transact
} from './contract/fixtures'

/** Compares every warm fold with one rebuilt from empty in the same transaction. */
class CheckedFolds extends DurableFolds {
  checks = 0
  readonly mismatches: ConversationId[] = []

  override async advance(tx: Tx, id: ConversationId): Promise<HistoryFold> {
    const warm = await super.advance(tx, id)
    const cold = await new DurableFolds().advance(tx, id)
    this.checks++
    if (!isDeepStrictEqual(warm, cold)) this.mismatches.push(id)
    return warm
  }
}

// Catches incremental fold state that drifts from a rebuild in any behavior the contract drives.
describe('Durable facts folds equal a rebuild at every read', () => {
  let checks = 0
  afterAll(() => {
    expect(checks).toBeGreaterThan(0)
  })
  for (const test of harnessContract)
    it(
      test.name,
      async () => {
        const folds: CheckedFolds[] = []
        await test.run(
          async (install) =>
            (
              await openDurableHarness(install, [], {
                folds: () => {
                  const value = new CheckedFolds()
                  folds.push(value)
                  return value
                }
              })
            ).harness
        )
        checks += folds.reduce((total, value) => total + value.checks, 0)
        expect(folds.flatMap((value) => value.mismatches)).toEqual([])
      },
      20000
    )
})

// Catches a facts read or child path whose cost grows with folded history instead of with new rows.
it('reads only unseen rows on repeated facts reads and on the child answer and stop paths', async () => {
  let opened!: Awaited<ReturnType<typeof openDurableHarness>>
  let folds!: DurableFolds
  await harnessContract
    .find((test) => test.name === 'children report running and per-run usage from their own entries')!
    .run(async (install) => {
      opened = await openDurableHarness(install, [], { folds: () => (folds = new DurableFolds()) })
      return opened.harness
    })
  await opened.harness.settle()
  const native = opened.native()
  const conversations = await native.commit((tx) => pages((cursor) => tx.scanConversations({}, 256, cursor)), context)
  const root = conversations.find((conversation) => !conversation.owner)!
  const child = conversations.find((conversation) => conversation.owner)!
  const lineages = await native.commit(
    async (tx) =>
      (await folds.advance(tx, root.id)).newestTasks.size + (await folds.advance(tx, child.id)).newestTasks.size,
    context
  )
  const counts: ReadCounts = { entries: 0, tasks: 0, taskReads: 0, submissions: 0 }
  const reset = () => Object.assign(counts, { entries: 0, tasks: 0, taskReads: 0, submissions: 0 })
  const read = () => native.commit((tx) => readFacts(countingTx(tx, counts), folds, root.id), context)

  const facts = await read()
  reset()
  expect(await read()).toEqual(facts)
  expect(counts).toEqual({ entries: 0, tasks: expect.any(Number), taskReads: 0, submissions: 0 })
  expect(counts.tasks).toBeLessThanOrEqual(lineages)

  await native.commit(
    (tx) => tx.appendEntry(root.id, { kind: 'proof', model: [{ role: 'user', content: 'later', timestamp: 1 }] }),
    context
  )
  reset()
  await read()
  expect(counts.entries).toBe(1)

  const commit = native.commit.bind(native)
  native.commit = (call, callContext) => commit((tx) => call(countingTx(tx, counts)), callContext)
  reset()
  const answer = await opened.behavior().withCall(threadId(root.id), async (ports) => {
    const value = await ports.helpers.awaitAnswer(threadId(child.id), 1, 'fold-answer' as Key)
    await ports.helpers.stop(threadId(child.id), 1)
    return value
  })
  expect(answer?.outcome).toBe('completed')
  expect(counts.entries).toBe(0)
})

it('keeps six child waiters asleep on unrelated commits across restart', async () => {
  const hold = holds()
  let scans = 0
  class CountingFolds extends DurableFolds {
    override advance(tx: Tx, id: ConversationId) {
      scans++
      return super.advance(tx, id)
    }
  }
  const opened = await openDurableHarness((p) => p.tools.register(hold.tool), [], {
    streamText: true,
    folds: () => new CountingFolds()
  })
  const h = opened.harness
  const root = await h.createThread()
  let last = performance.now()
  let lag = 0
  const tick = () => {
    const now = performance.now()
    lag = Math.max(lag, now - last)
    last = now
  }
  const timer = setInterval(tick, 10)
  try {
    for (let round = 0; round < 2; round++) {
      const labels = Array.from({ length: 6 }, (_, i) => 'page-' + round + '-' + i)
      const outputs = labels.map((label) => label + ' long document excerpt'.repeat(600))
      const children = await Promise.all(labels.map((label) => spawnBackground(h, root, label)))
      const answers = Promise.all(
        children.map((child, i) =>
          h.withCall(root, async (p) => {
            const label = labels[i]
            h.script(child, [callTool('hold', { id: label }), reply(outputs[i])])
            await p.helpers.message(child, message(outputs[i]), key(label + '-msg'), 1)
            return p.helpers.awaitAnswer(child, 1, key(label + '-msg'))
          })
        )
      )
      await Promise.all(labels.map((label) => hold.started(label)))
      await new Promise((resolve) => setImmediate(resolve))
      scans = 0
      for (let i = 0; i < 10; i++) {
        await opened.native().commit(
          (tx) =>
            tx.appendEntry(Number(root) as ConversationId, {
              kind: 'proof',
              model: [{ role: 'user', content: 'other', timestamp: i }]
            }),
          context
        )
        await new Promise((resolve) => setImmediate(resolve))
      }
      const unrelated = scans
      labels.forEach((label) => hold.release(label))
      expect(await answers).toEqual(outputs.map((text) => ({ text, outcome: 'completed' })))
      await h.settle()
      const start = performance.now()
      await h.restart()
      const elapsed = performance.now() - start
      tick()
      expect(elapsed).toBeLessThan(5000)
      expect(lag).toBeLessThan(1000)
      for (const [i, child] of children.entries()) expect(assistantTexts(await read(h, child))).toContain(outputs[i])
      expect.soft(unrelated).toBe(0)
    }
  } finally {
    clearInterval(timer)
  }
}, 20000)

it('aborts unhosted work before resuming a sibling root on the same scheduler', async () => {
  const hold = holds()
  const missing = new Set<string>()
  const started = latch()
  const finish = latch()
  let reports = 0
  const { harness: h } = await openDurableHarness(
    (p) => {
      p.tools.register(hold.tool)
      p.jobs.register('subagent-report', async () => {
        reports++
        started.release()
        await finish.promise
      })
    },
    [],
    {
      owns: (thread) => !missing.has(thread)
    }
  )
  const lost = await h.createThread()
  const kept = await h.createThread()
  for (const thread of [lost, kept]) {
    h.script(thread, [callTool('hold', { id: thread }), reply('answer ' + thread)])
    await h.sendUser(thread, 'start')
    await hold.started(thread)
  }
  const child = await spawnBackground(h, lost, 'page')
  await transact(h, lost, (facts) =>
    step([ensureReport(facts, { child, runKey: key('page'), run: 1, text: 'page' })], null)
  )
  await started.promise
  missing.add(child)
  missing.add(lost)
  await h.restart()
  finish.release()
  hold.release(lost)
  hold.release(kept)
  await h.settle()
  expect(assistantTexts(await read(h, kept))).toContain('answer ' + kept)
  expect(assistantTexts(await read(h, lost))).not.toContain('answer ' + lost)
  expect(hold.invocations(lost)).toBe(1)
  expect(reports).toBe(1)
}, 10000)
