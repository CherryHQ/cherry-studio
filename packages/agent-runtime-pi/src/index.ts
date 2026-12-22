import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'

import * as z from 'zod'

import {
  runtimeId,
  ThreadFeed,
  type BackendId,
  type InputState,
  type ThreadHandle,
  type Thread
} from '@cherrystudio/agent-runtime'
import { withStartupSignal, type LaunchSpec, type SpawnStdio } from '@cherrystudio/agent-runtime/stdio'

import { connectRpc, PiRejection } from './rpc'
import { createTurn } from './turn'

export interface PiSessionOptions {
  backendId: BackendId
  launch: LaunchSpec
  spawn: SpawnStdio
  signal?: AbortSignal
  mcpServers?: readonly { name: string; url: string; headers?: Readonly<Record<string, string>> }[]
  onEvent?: (event: Readonly<Record<string, unknown>>) => void
  report: (error: unknown) => void
}

const state = z.object({ sessionId: z.string(), model: z.object({ provider: z.string(), id: z.string() }).optional() })
const stats = z.object({ contextUsage: z.object({ contextWindow: z.number(), tokens: z.number().nullable() }) })
function failure(operation: string, error: unknown) {
  return {
    status: error instanceof PiRejection ? ('rejected' as const) : ('unknown' as const),
    error: { operation, code: 'pi-rpc', message: error instanceof Error ? error.message : String(error) }
  }
}

export async function startPiSession(options: PiSessionOptions): Promise<ThreadHandle> {
  const { launch, spawn, backendId, report } = options
  const signal = options.signal ?? new AbortController().signal
  signal.throwIfAborted()
  const args = [...launch.args, '--mode', 'rpc']
  const env = { ...launch.env }
  delete env.CHERRY_PI_MCP
  const nonce = randomUUID()
  const mcp = Boolean(options.mcpServers?.length)
  if (mcp) {
    args.push('--extension', fileURLToPath(new URL('../dist/extension.mjs', import.meta.url)))
    env.CHERRY_PI_MCP = JSON.stringify({ nonce, servers: options.mcpServers })
  }
  const child = spawn({ ...launch, args, env })
  const feed = new ThreadFeed({ type: 'snapshot', messages: [], inputs: [], activity: { state: 'idle' } }, report)
  let ready = !mcp
  let active: ReturnType<typeof createTurn> | undefined
  let closing: Promise<void> | undefined
  let lost = false
  const close = () =>
    (closing ??= child.closeAndJoin().catch((error) => {
      closing = undefined
      throw error
    }))

  function finish(outcome: InputState['outcome'], error?: string) {
    if (!active) return
    feed.publish({
      type: 'input.changed',
      input: {
        inputId: active.inputId,
        facts: active.accepted ? ['accepted'] : [],
        outcome,
        ...(error && { error: failure('prompt', error).error })
      }
    })
    feed.publish({ type: 'activity.changed', activity: { state: 'idle' } })
    active = undefined
  }

  function event(record: Record<string, unknown>) {
    if (record.type === 'extension_ui_request') {
      if (record.message === nonce + ':ready') {
        ready = true
        return
      }
      if (record.message === nonce + ':failed') return
      if (['confirm', 'input', 'select', 'editor'].includes(String(record.method)))
        child.stdin.write(JSON.stringify({ type: 'extension_ui_response', id: record.id, cancelled: true }) + '\n')
    }
    try {
      options.onEvent?.(record)
    } catch (error) {
      report(error)
    }
    const result = active?.project(record)
    if (active && result) {
      active.accepted = true
      finish(result.outcome, result.error)
    }
  }

  const request = connectRpc(child, event, () => {
    lost = true
    finish('unanswered', 'Pi process closed before settlement')
    feed.close(closing ? 'shutdown' : 'source-lost')
    if (!closing) void close().catch(report)
  })
  const thread: Thread = await withStartupSignal(
    signal,
    async () => {
      const initial = state.parse(await request({ type: 'get_state' }))
      if (lost) throw new Error('Pi closed during startup')
      if (!ready) throw new Error('Pi HTTP MCP extension failed to initialize')
      return { backendId, id: runtimeId<'thread'>(initial.sessionId) }
    },
    close
  )
  return {
    thread,
    async observe(sink) {
      if (lost || closing) return failure('observe', 'Pi session closed')
      return { status: 'confirmed', value: feed.observe(sink) }
    },
    input: {
      async submit({ inputId, text }) {
        if (active || lost || closing)
          return { inputId, ...failure('prompt', new PiRejection('Pi session busy or closed')) }
        const turn = createTurn(feed, thread, inputId)
        active = turn
        try {
          const response = await request({ type: 'prompt', message: text })
          const handled = z.object({ disposition: z.literal('handled') }).safeParse(response).success
          const facts = handled ? (['accepted', 'locally-handled'] as const) : (['accepted'] as const)
          if (active === turn) {
            turn.accepted = !handled
            feed.publish({ type: 'input.changed', input: { inputId, facts } })
            if (handled) active = undefined
            else feed.publish({ type: 'activity.changed', activity: { state: 'active' } })
          }
          return { status: 'acknowledged', inputId, facts }
        } catch (error) {
          if (active === turn) active = undefined
          return { inputId, ...failure('prompt', error) }
        }
      }
    },
    async interrupt() {
      try {
        await request({ type: 'abort' })
        return { status: 'confirmed', value: undefined }
      } catch (error) {
        return failure('abort', error)
      }
    },
    async contextUsage() {
      try {
        const { model } = state.parse(await request({ type: 'get_state' }))
        const { contextUsage } = stats.parse(await request({ type: 'get_session_stats' }))
        if (!model) return failure('contextUsage', 'No model')
        const id = model.provider + '/' + model.id
        return {
          status: 'confirmed',
          value: {
            model: id,
            revision: id,
            basis: 'current-context',
            contextWindow: contextUsage.contextWindow,
            ...(contextUsage.tokens !== null && {
              used: { tokens: contextUsage.tokens, precision: 'estimated' as const }
            })
          }
        }
      } catch (error) {
        return failure('contextUsage', error)
      }
    },
    release: close
  }
}
