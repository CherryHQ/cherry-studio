import { PassThrough } from 'node:stream'

import type { RpcCommand, RpcSessionState } from '@earendil-works/pi-coding-agent'
import { expect, expectTypeOf, it, vi } from 'vitest'

import { runtimeId, type ObservationPayload } from '@cherrystudio/agent-runtime'

import { startPiRpc, startPiSession } from '../src'

async function fixture() {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const send = (record: object) => stdout.write(JSON.stringify(record) + '\n')
  const closed = Promise.withResolvers<{ kind: 'exited'; code: number; signal: null }>()
  const closeAndJoin = vi.fn(async () => {
    stdout.end()
    closed.resolve({ kind: 'exited', code: 0, signal: null })
  })
  let sessionId = 'session'
  stdin.on('data', (chunk) => {
    const { type, id, message } = JSON.parse(String(chunk))
    if (message === '/switch') sessionId = 'new'
    if (message === 'compacting') return
    if (message === 'disconnect') {
      stdout.end()
      return
    }
    send({
      id,
      type: 'response',
      command: type,
      success: message !== 'reject',
      data: type === 'get_state' ? { sessionId } : { disposition: message === '/switch' ? 'handled' : 'started' }
    })
  })
  const events: ObservationPayload[] = []
  const handle = await startPiSession({
    backendId: runtimeId('pi'),
    launch: { executable: 'pi', args: [], cwd: '.', env: {} },
    report: console.error,
    spawn(spec) {
      expect(spec.args).toEqual(['--mode', 'rpc'])
      return { stdin, stdout, stderr: new PassThrough(), closed: closed.promise, closeAndJoin }
    }
  })
  const observed = await handle.observe((e) => {
    events.push(e)
  })
  if (observed.status !== 'confirmed') throw Error('Missing observation')
  const submit = (text = 'prompt') => handle.input.submit({ inputId: runtimeId(text), text })
  const end = (stopReason: string) =>
    send({ type: 'message_end', message: { role: 'assistant', content: [], stopReason, errorMessage: 'failed model' } })
  const outcome = async () => {
    await observed.value.drain()
    return events.filter((e) => e.type === 'input.changed').at(-1)?.input.outcome
  }
  return { send, submit, end, outcome, events, handle, closeAndJoin }
}

it.each([
  ['length', false, 'unanswered'],
  ['error', false, 'failed'],
  ['aborted', false, 'aborted'],
  ['stop', true, 'aborted'],
  ['stop', false, 'completed']
] as const)('settles %s with aborted=%s as %s', async (reason, aborted, expected) => {
  const f = await fixture()
  expect((await f.submit()).status).toBe('acknowledged')
  f.end(reason)
  f.send({ type: 'agent_end' })
  expect(await f.outcome()).toBeUndefined()
  if (aborted) expect((await f.handle.interrupt!()).status).toBe('confirmed')
  f.send({ type: 'agent_settled', aborted })
  expect(await f.outcome()).toBe(expected)
  await Promise.all([f.handle.release(), f.handle.release()])
  expect(f.closeAndJoin).toHaveBeenCalledOnce()
})

it('keeps retries in the same turn and rejects concurrent input', async () => {
  const f = await fixture()
  expect((await f.submit('reject')).status).toBe('rejected')
  await f.submit()
  f.end('error')
  f.send({ type: 'agent_end', willRetry: true })
  expect((await f.submit('other')).status).toBe('rejected')
  f.end('stop')
  f.send({ type: 'agent_settled', aborted: false })
  expect(await f.outcome()).toBe('completed')
  await f.handle.release()
})

it('does not claim acceptance on loss before the prompt response', async () => {
  const f = await fixture()
  expect((await f.submit('disconnect')).status).toBe('unknown')
  await vi.waitFor(() => expect(f.events.some((e) => e.type === 'closed' && e.reason === 'source-lost')).toBe(true))
  expect(f.events.some((e) => e.type === 'input.changed' && e.input.facts.includes('accepted'))).toBe(false)
})

it('marks a previously accepted turn unanswered on transport loss', async () => {
  const f = await fixture()
  await f.submit()
  await f.closeAndJoin()
  await vi.waitFor(() =>
    expect(f.events.some((e) => e.type === 'input.changed' && e.input.outcome === 'unanswered')).toBe(true)
  )
})

it('keeps running after release until the dispatched turn settles', async () => {
  const f = await fixture()
  await f.submit()
  const released = f.handle.release()
  expect(f.closeAndJoin).not.toHaveBeenCalled()
  expect((await f.submit('next')).status).toBe('rejected')
  f.end('stop')
  f.send({ type: 'agent_settled', aborted: false })
  await released
  await vi.waitFor(() => expect(f.closeAndJoin).toHaveBeenCalledOnce())
})

it('retires a thread if a handled extension command replaces its session', async () => {
  const f = await fixture()
  await f.submit('/switch')
  expect((await f.submit('next')).status).toBe('rejected')
  await f.closeAndJoin()
})

it('preserves Unicode separators and streams text after a non-text block', async () => {
  const f = await fixture()
  await f.submit()
  const text = 'before\u2028middle\u2029after'
  f.send({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 1, delta: text } })
  await f.outcome()
  expect(f.events).toContainEqual(expect.objectContaining({ type: 'message.text-append', text }))
  await f.closeAndJoin()
})

it('allows prompt preflight to outlast the control timeout', async () => {
  const f = await fixture()
  vi.useFakeTimers()
  try {
    const pending = f.submit('compacting')
    await vi.advanceTimersByTimeAsync(31000)
    expect(f.closeAndJoin).not.toHaveBeenCalled()
    f.send({ type: 'response', id: '2', command: 'prompt', success: true, data: { disposition: 'started' } })
    expect((await pending).status).toBe('acknowledged')
  } finally {
    vi.useRealTimers()
    await f.closeAndJoin()
  }
})

it('forwards command fields unchanged and matches out-of-order replies with transport IDs', async () => {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const sent: RpcCommand[] = []
  function reply(command: RpcCommand, data: unknown) {
    stdout.write(
      JSON.stringify({ type: 'response', id: command.id, command: command.type, success: true, data }) + '\n'
    )
  }
  stdin.on('data', (chunk) => {
    const command: RpcCommand = JSON.parse(chunk.toString())
    if (command.type === 'get_state') reply(command, { sessionId: 'fixture' })
    else sent.push(command)
  })
  const client = await startPiRpc({
    backendId: runtimeId('pi'),
    launch: { executable: 'pi', args: [], cwd: '.', env: {} },
    report: console.error,
    spawn: () => ({
      stdin,
      stdout,
      stderr: new PassThrough(),
      closed: new Promise(() => {}),
      async closeAndJoin() {
        stdout.end()
      }
    })
  })
  try {
    expectTypeOf(client.request({ type: 'get_state' })).toEqualTypeOf<Promise<RpcSessionState>>()
    const prompt: RpcCommand = {
      id: 'caller',
      type: 'prompt',
      message: 'hello',
      images: [{ type: 'image', mimeType: 'image/png', data: 'AA==' }],
      streamingBehavior: 'followUp'
    }
    const bash: RpcCommand = { id: 'caller', type: 'bash', command: 'echo fixture', excludeFromContext: false }
    const first = client.request(prompt)
    const second = client.request(bash)
    expect(sent).toEqual([
      { ...prompt, id: expect.any(String) },
      { ...bash, id: expect.any(String) }
    ])
    expect(sent[0].id).not.toBe(sent[1].id)
    expect(prompt.id).toBe('caller')
    reply(sent[1], { output: 'fixture' })
    reply(sent[0], { disposition: 'queued' })
    expect(await first).toEqual({ disposition: 'queued' })
    expect(await second).toEqual({ output: 'fixture' })
  } finally {
    await client.close()
  }
})

it.each(['shared', 'in-process'] as const)('rejects %s before launching a Pi process', async (placement) => {
  const spawn = vi.fn(() => {
    throw new Error('unexpected spawn')
  })
  await expect(
    startPiRpc({
      backendId: runtimeId('pi'),
      launch: { executable: 'pi', args: [], cwd: '.', env: {} },
      report: console.error,
      placement,
      spawn
    })
  ).rejects.toThrow('Unsupported runtime placement')
  expect(spawn).not.toHaveBeenCalled()
})
