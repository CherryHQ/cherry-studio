import { BACKGROUND_CONTEXT, withCancel } from '@earendil-works/chord/context'
import type { ToolExecutionApi } from '@earendil-works/pi-durable'
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node'
import { createBashTool } from '@earendil-works/pi-durable/tools'
import { afterEach, expect, it, vi } from 'vitest'

import { withDurableShellTimeout } from './durableShellTimeout'

const tool = () => withDurableShellTimeout(createBashTool())

function executionApi(onOutput: (text: string) => void) {
  const env = new NodeExecutionEnv({ cwd: process.cwd() })
  let output = ''
  const unused = (): never => {
    throw new Error('Unexpected shell API access')
  }
  const api: ToolExecutionApi = {
    get taskId() {
      return unused()
    },
    get conversationId() {
      return unused()
    },
    get callId() {
      return unused()
    },
    caller: 'model',
    get registry() {
      return unused()
    },
    get models() {
      return unused()
    },
    agent: unused,
    now: Date.now,
    watchDoc: unused,
    snapshot: unused,
    snapshotAsOf: unused,
    details: unused,
    commit: unused,
    memo: unused,
    createTask: unused,
    getTask: unused,
    waitForTask: unused,
    conversation: unused,
    executeTool: unused,
    env,
    output: (chunk: string | Uint8Array) => {
      const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString()
      output += text
      onOutput(text)
    },
    retainedOutput: () => ({ text: output, truncated: false }),
    diagnostic: () => {},
    outputWindow: undefined,
    wake: undefined,
    checkpoint: undefined,
    readSignal: unused
  }
  return { api, env }
}

afterEach(() => vi.useRealTimers())

it.skipIf(process.platform === 'win32')(
  'times out an unfinished native command and reaps its child after output',
  { tags: ['native/macos'] },
  async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const started = Promise.withResolvers<number>()
    const { context, cancel } = withCancel(BACKGROUND_CONTEXT)
    const { api, env } = executionApi((text) => {
      const pid = /child:(\d+)/.exec(text)?.[1]
      if (pid) started.resolve(Number(pid))
    })
    const execution = tool().execute(
      { command: 'sleep 600 & child=$!; echo "child:$child"; wait "$child"' },
      api,
      context
    )
    const outcome = execution.catch((error: unknown) => error)
    try {
      const pid = await started.promise
      process.kill(pid, 0)
      await vi.advanceTimersByTimeAsync(120_000)
      expect(await outcome).toMatchObject({ message: expect.stringContaining('timed out after 120 seconds') })
      vi.useRealTimers()
      await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow())
    } finally {
      cancel()
      await outcome
      await env.cleanup(BACKGROUND_CONTEXT)
    }
  }
)

it.skipIf(process.platform === 'win32')(
  'honors longer explicit deadlines and returns successful native output',
  { tags: ['native/macos'] },
  async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const ready = Promise.withResolvers<void>()
    const { context, cancel } = withCancel(BACKGROUND_CONTEXT)
    const { api, env } = executionApi((text) => {
      if (text.includes('ready')) ready.resolve()
    })
    const execution = tool().execute({ command: 'echo ready; sleep 0.2; echo completed', timeout: 600 }, api, context)
    try {
      await ready.promise
      await vi.advanceTimersByTimeAsync(120_000)
      expect(await execution).toMatchObject({
        structuredOutput: { exitCode: 0, output: expect.stringContaining('completed') }
      })
    } finally {
      cancel()
      await env.cleanup(BACKGROUND_CONTEXT)
    }
  }
)

it.skipIf(process.platform === 'win32')(
  'retains native validation and explicit short deadlines',
  { tags: ['native/macos'] },
  async () => {
    const { api, env } = executionApi(() => {})
    try {
      await expect(tool().execute({ command: 'echo invalid', timeout: 0 }, api, BACKGROUND_CONTEXT)).rejects.toThrow(
        'Invalid timeout'
      )
      await expect(tool().execute({ command: 'sleep 600', timeout: 0.05 }, api, BACKGROUND_CONTEXT)).rejects.toThrow(
        'timed out after 0.05 seconds'
      )
    } finally {
      await env.cleanup(BACKGROUND_CONTEXT)
    }
  }
)

it.skipIf(process.platform === 'win32')(
  'aborts the real shell process tree promptly despite an explicit long timeout',
  { tags: ['native/macos'], timeout: 15_000 },
  async () => {
    const ready = Promise.withResolvers<number[]>()
    const { context, cancel } = withCancel(BACKGROUND_CONTEXT)
    let output = ''
    const bounded = async <T>(promise: Promise<T>, ms: number): Promise<T> => {
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        return await Promise.race([
          promise,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error(`Wait exceeded ${ms} ms`)), ms)
          })
        ])
      } finally {
        clearTimeout(timer)
      }
    }
    const { api, env } = executionApi((text) => {
      output += text
      const match = /shell:(\d+) child:(\d+)/.exec(output)
      if (match) {
        ready.resolve([Number(match[1]), Number(match[2])])
      }
    })
    const execution = tool().execute(
      {
        // A failed run must not leave a long-lived child process behind.
        command: 'sleep 30 & child=$!; echo "shell:$$ child:$child"; wait "$child"; echo POST_WAIT_SENTINEL',
        timeout: 600
      },
      api,
      context
    )
    const outcome = execution.catch((error: unknown) => error)
    try {
      const runningPids = await bounded(ready.promise, 5000)
      // Signal 0 checks PID liveness, not whether the process still belongs to this test.
      for (const pid of runningPids) process.kill(pid, 0)
      const abortedAt = performance.now()
      cancel()
      await expect(bounded(execution, 5000)).rejects.toMatchObject({ code: 'aborted', message: 'aborted' })
      expect(performance.now() - abortedAt).toBeLessThan(3000)
      await vi.waitFor(
        () => {
          for (const pid of runningPids) {
            expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }))
          }
        },
        { timeout: 2000 }
      )
      expect(output).not.toContain('POST_WAIT_SENTINEL')
    } finally {
      cancel()
      await bounded(outcome, 2000)
      await env.cleanup(BACKGROUND_CONTEXT)
    }
  }
)
