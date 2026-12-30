import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'

import type { RpcCommand } from '@earendil-works/pi-coding-agent'
import * as z from 'zod'

import {
  findRefusedRuntimeOption,
  leaseResource,
  resolvePlacement,
  type AgentRuntime,
  type OperationResult,
  type PlacementRequest,
  type RuntimeCapabilities,
  runtimeId,
  ThreadFeed,
  type BackendId,
  type InputState,
  type InputDraft,
  type SubmitInput,
  type ThreadHandle,
  type Thread
} from '@cherrystudio/agent-runtime'
import {
  spawnLocalAgentStdio,
  withStartupSignal,
  type LaunchSpec,
  type StdioProcess,
  type SpawnStdio
} from '@cherrystudio/agent-runtime/stdio'

import { connectRpc, PiRejection, type PiRequest } from './rpc'
import { createTurn } from './turn'

export type PiImage = NonNullable<Extract<RpcCommand, { type: 'prompt' }>['images']>[number]
export type { RpcCommand, RpcResponse, RpcSessionState } from '@earendil-works/pi-coding-agent'

export interface PiSessionOptions {
  backendId: BackendId
  launch: LaunchSpec
  placement?: PlacementRequest
  spawn?: SpawnStdio
  signal?: AbortSignal
  mcpServers?: readonly { name: string; url: string; headers?: Readonly<Record<string, string>>; timeoutMs?: number }[]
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

async function openPi(
  options: PiSessionOptions,
  project?: (record: Record<string, unknown>) => void,
  disconnect?: (closing: boolean) => void
) {
  resolvePlacement(options.placement, 'isolated', ['isolated'])
  const { launch, spawn, report } = options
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
  const spec = { ...launch, args, env }
  const child = spawn ? spawn(spec) : spawnLocalAgentStdio(spec, true)
  let ready = !mcp
  let closing = false
  let lost = false
  const lease = leaseResource('isolated', { ownership: 'owned', resource: child, close: () => child.closeAndJoin() })
  const close = () => {
    closing = true
    return lease.release()
  }

  function event(record: Record<string, unknown>) {
    if (record.type === 'extension_ui_request') {
      if (record.message === nonce + ':ready') {
        ready = true
        return
      }
      if (record.message === nonce + ':failed') {
        ready = false
        if (initialized) {
          report(new Error('Pi HTTP MCP discovery failed'))
          void close().catch(report)
        }
        return
      }
      if (['confirm', 'input', 'select', 'editor'].includes(String(record.method)))
        child.stdin.write(JSON.stringify({ type: 'extension_ui_response', id: record.id, cancelled: true }) + '\n')
    }
    try {
      options.onEvent?.(record)
    } catch (error) {
      report(error)
    }
    project?.(record)
  }
  let initialized = false
  const request = connectRpc(child, event, () => {
    lost = true
    disconnect?.(closing)
    if (!closing) void close().catch(report)
  })
  const initial = await withStartupSignal(
    signal,
    async () => {
      const value = state.parse(await request({ type: 'get_state' }))
      if (lost) throw new Error('Pi closed during startup')
      if (!ready) throw new Error('Pi HTTP MCP extension failed to initialize')
      initialized = true
      return value
    },
    close
  )
  return { initial, request, close, closed: child.closed, unavailable: () => lost || closing }
}

export async function startPiRpc(
  options: PiSessionOptions
): Promise<{ request: PiRequest; close: () => Promise<void>; closed: StdioProcess['closed'] }> {
  const { request, close, closed } = await openPi(options)
  return { request, close, closed }
}

export interface PiThreadHandle extends ThreadHandle {
  readonly input: { readonly submit: SubmitInput<InputDraft & { images?: PiImage[] }> }
}

export const piRuntimeCapabilities: RuntimeCapabilities = {
  mcpTransports: ['http'],
  resumeSemantics: { mcpServersMode: 'replace' }
}

export interface PiRuntimeOptions {
  readonly backendId: BackendId
  readonly launch: LaunchSpec
  readonly placement?: PlacementRequest
  readonly spawn?: SpawnStdio
  readonly capabilities?: RuntimeCapabilities
  readonly report: (error: unknown) => void
}

export interface PiSessionLaunchOptions {
  readonly signal?: AbortSignal
  readonly mcpServers?: PiSessionOptions['mcpServers']
  readonly onEvent?: PiSessionOptions['onEvent']
  /** Optional native session file path passed to `--session` when restoring. */
  readonly sessionFile?: string
}

export interface PiRuntime extends AgentRuntime<PiSessionLaunchOptions, PiSessionLaunchOptions, PiThreadHandle> {
  readonly capabilities: RuntimeCapabilities
  create(options?: PiSessionLaunchOptions): Promise<OperationResult<PiThreadHandle>>
  open(thread: Thread, options?: PiSessionLaunchOptions): Promise<OperationResult<PiThreadHandle>>
}

export function createPiRuntime(options: PiRuntimeOptions): PiRuntime {
  resolvePlacement(options.placement, 'isolated', ['isolated'])
  const capabilities = options.capabilities ?? piRuntimeCapabilities
  const handles = new Set<PiThreadHandle>()
  let closed = false

  async function launchSession(
    operation: 'create' | 'open',
    launchOptions: PiSessionLaunchOptions | undefined,
    extraArgs: readonly string[] = []
  ): Promise<OperationResult<PiThreadHandle>> {
    if (closed) return { status: 'rejected', error: { operation, code: 'closed', message: 'Pi runtime is closed' } }
    const refused = findRefusedRuntimeOption(capabilities, operation, {
      cwd: options.launch.cwd,
      mcpServers: launchOptions?.mcpServers
    })
    if (refused) return { status: 'unsupported', error: refused }
    try {
      const handle = await startPiSessionHandle({
        backendId: options.backendId,
        launch: extraArgs.length ? { ...options.launch, args: [...options.launch.args, ...extraArgs] } : options.launch,
        placement: options.placement,
        spawn: options.spawn,
        signal: launchOptions?.signal,
        mcpServers: launchOptions?.mcpServers,
        onEvent: launchOptions?.onEvent,
        report: options.report
      })
      const tracked: PiThreadHandle = {
        ...handle,
        async release() {
          handles.delete(tracked)
          await handle.release()
        }
      }
      if (closed) {
        await tracked.release()
        return { status: 'rejected', error: { operation, code: 'closed', message: 'Pi runtime is closed' } }
      }
      handles.add(tracked)
      return { status: 'confirmed', value: tracked }
    } catch (error) {
      return failure(operation, error)
    }
  }

  return {
    capabilities,
    create: (launchOptions) => launchSession('create', launchOptions),
    open: (thread, launchOptions) => {
      if (closed)
        return Promise.resolve({
          status: 'rejected',
          error: { operation: 'open', code: 'closed', message: 'Pi runtime is closed' }
        })
      if (thread.backendId !== options.backendId) {
        return Promise.resolve({
          status: 'rejected',
          error: { operation: 'open', code: 'backend-mismatch', message: 'Invalid backend' }
        })
      }
      const target = launchOptions?.sessionFile ?? thread.id
      return launchSession('open', launchOptions, ['--session', target])
    },
    async shutdown() {
      closed = true
      const active = [...handles]
      handles.clear()
      try {
        await Promise.all(active.map((handle) => handle.release()))
        return { status: 'confirmed', value: undefined }
      } catch (error) {
        return failure('shutdown', error)
      }
    }
  }
}
async function startPiSessionHandle(options: PiSessionOptions): Promise<PiThreadHandle> {
  const { backendId, report } = options
  const feed = new ThreadFeed({ type: 'snapshot', messages: [], inputs: [], activity: { state: 'idle' } }, report)
  let released = false
  let active: ReturnType<typeof createTurn> | undefined
  function clearTurn() {
    active = undefined
    if (released) void close().catch(report)
  }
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
    clearTurn()
  }

  const { initial, request, close, unavailable } = await openPi(
    options,
    (record) => {
      const result = active?.project(record)
      if (active && result) {
        active.accepted = true
        finish(result.outcome, result.error)
      }
    },
    (closing) => {
      finish('unanswered', 'Pi process closed before settlement')
      feed.close(closing ? 'shutdown' : 'source-lost')
    }
  )
  const thread: Thread = { backendId, id: runtimeId<'thread'>(initial.sessionId) }
  return {
    thread,
    async observe(sink) {
      if (released || unavailable()) return failure('observe', 'Pi session closed')
      return { status: 'confirmed', value: feed.observe(sink) }
    },
    input: {
      async submit({ inputId, text, images }) {
        if (released || active || unavailable())
          return { inputId, ...failure('prompt', new PiRejection('Pi session busy or closed')) }
        const turn = createTurn(feed, thread, inputId)
        active = turn
        try {
          const response = await request({ type: 'prompt', message: text, images })
          const handled = z.object({ disposition: z.literal('handled') }).safeParse(response).success
          const facts = handled ? (['accepted', 'locally-handled'] as const) : (['accepted'] as const)
          if (active === turn) {
            turn.accepted = !handled
            feed.publish({ type: 'input.changed', input: { inputId, facts } })
            if (handled) {
              // Extension commands can replace the session even on a single-thread connection.
              if ((await request({ type: 'get_state' })).sessionId !== thread.id) {
                released = true
                feed.close('source-lost')
              }
              clearTurn()
            } else feed.publish({ type: 'activity.changed', activity: { state: 'active' } })
          }
          return { status: 'acknowledged', inputId, facts }
        } catch (error) {
          if (active === turn) clearTurn()
          return { inputId, ...failure('prompt', error) }
        }
      }
    },
    async interrupt() {
      if (released || unavailable()) return failure('interrupt', 'Pi session closed')
      try {
        await request({ type: 'abort' })
        return { status: 'confirmed', value: undefined }
      } catch (error) {
        return failure('abort', error)
      }
    },
    async contextUsage() {
      if (released || unavailable()) return failure('contextUsage', 'Pi session closed')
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
    async compact(instructions) {
      if (released || unavailable()) return failure('compact', 'Pi session closed')
      try {
        const { summary } = await request({ type: 'compact', customInstructions: instructions })
        return { status: 'confirmed', value: { compacted: true, summary } }
      } catch (error) {
        return failure('compact', error)
      }
    },
    async release() {
      released = true
      if (!active) await close()
    }
  }
}
