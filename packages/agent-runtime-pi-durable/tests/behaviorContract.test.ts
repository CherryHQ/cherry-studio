import { describe, expect, it } from 'vitest'

import { install, type Entries } from '@cherrystudio/agent-behavior'
import { createScriptedHost, harnessContract } from '@cherrystudio/agent-behavior/testing'

import { openDurableHarness } from './behaviorHarness'

describe('agent-behavior contract on Pi Durable', () => {
  for (const test of harnessContract) {
    it(test.name, async () => test.run(async (install) => (await openDurableHarness(install)).harness), 10000)
  }
})

async function openBehavior() {
  const host = createScriptedHost({
    settings: {
      goalDefaults: { maxGoalRounds: 5, maxGoalRoundsCeiling: 10, blockedAfter: 2 },
      autonomy: 'auto',
      permissionMode: 'bypassPermissions',
      attendance: 'stream',
      maxBackground: 2,
      offloadThreshold: 4000
    }
  })
  let entries: Entries
  const { harness } = await openDurableHarness(
    (ports) => {
      entries = install(ports, host).entries
    },
    [],
    {
      modelId: 'test',
      configureChild: (_child, parent) => ({ model: { provider: `thread-${parent}`, modelId: 'test' } })
    }
  )
  const parent = await harness.createThread()
  const read = () => harness.withCall(parent, (ports) => ports.ledger.read(parent))
  return { harness, parent, read, entries: () => entries }
}

it('records a stop only once across a retry and SQLite reopen', async () => {
  const { harness, parent, read, entries } = await openBehavior()
  const stop = () => harness.withCall(parent, (ports) => entries().userStop(ports, parent, 'same-request'))
  await stop()
  await stop()
  await harness.restart()
  await stop()
  const stops = (await read()).history.filter((entry) => entry.kind === 'record' && entry.record.type === 'turn-stop')
  expect(stops).toHaveLength(1)
})

it('rejects a detached continuation before recording another foreground child run', async () => {
  const { harness, parent, read, entries } = await openBehavior()
  harness.script(parent, [
    { text: '', toolCalls: [{ name: 'subagent', args: { description: 'check', prompt: 'check', background: false } }] },
    { text: 'child answer' },
    { text: 'done' }
  ])
  await harness.sendUser(parent, 'start')
  await harness.settle()
  const before = await read()
  const [child] = before.children.keys()
  expect(JSON.stringify(await harness.withCall(child, (ports) => ports.ledger.modelContext(child)))).toContain(
    'child answer'
  )
  expect(before.children.get(child)?.runUsage).toHaveLength(1)
  await expect(
    harness.withCall(parent, (ports) =>
      entries().messageSubagent(ports, child, 'more', 'retry', new AbortController().signal)
    )
  ).rejects.toThrow('cannot detach a foreground child')
  const after = await read()
  expect(after.history).toEqual(before.history)
  expect(after.children).toEqual(before.children)
})
