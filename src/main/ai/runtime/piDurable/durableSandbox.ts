import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { type FileHandle, mkdir, mkdtemp, open, rm } from 'node:fs/promises'
import { constants } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

import type { Context } from '@earendil-works/chord/context'
import type { ToolExecutionApi } from '@earendil-works/pi-durable'
import type {
  ExecutionEnv,
  ExecutionError,
  Result,
  ShellExecOptions,
  ShellExecResult
} from '@earendil-works/pi-durable/env'
import type { createBashTool } from '@earendil-works/pi-durable/tools'

import { application } from '@application'
import type { SandboxCompletion, SandboxSpec } from '@cherrystudio/sandbox/types'
import { loggerService } from '@logger'
import {
  resolveSandbox,
  type SandboxOverlay,
  type SandboxPolicy,
  trustedSandboxPath
} from '@main/ai/toolApproval/sandboxPolicy'
import { runsInSandbox } from '@main/ai/toolApproval/toolGuards'
import { isMac, isWin } from '@main/core/platform'
import { isSameOrInside } from '@main/utils/file'

const logger = loggerService.withContext('DurableSandbox')

type BashTool = ReturnType<typeof createBashTool>

const SHELL = '/bin/bash'
const OUTPUT_LIMIT_BYTES = 8 * 1024 * 1024
// Contained calls run without a card and their output reaches the model, so they get no secrets.
const ENV_ALLOWLIST = new Set(['HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LANGUAGE', 'TERM', 'TZ', 'COLORTERM'])

const GUIDANCE =
  'Commands run in a sandbox: they have no network access, can write only to the workspace, the Agent data directory and the temp directory, and can read little of the home directory. ' +
  'If a command needs any of these, run it again with `dangerouslyDisableSandbox: true`; Cherry Studio asks the user to approve that call, so do not ask in chat first.'

export interface DurableSandbox {
  /** Contained calls run in the sandbox; a call that sets `dangerouslyDisableSandbox` runs the tool on the host. */
  wrapBash(tool: BashTool): BashTool
  /** Drops the `PATH` entries a session could plant a binary in, as for a contained call's own `PATH`. */
  trustedPath(value: string | undefined): Promise<string>
  close(): Promise<void>
}

/** Translates a resolved policy into MXC grants; `adapterReads` are paths MXC itself needs to run a shell. */
export function toMxcGrants(policy: SandboxPolicy, sessionPaths: readonly string[], adapterReads: readonly string[]) {
  // MXC denies every host, so allowed domains cannot widen the network.
  // oxlint-disable-next-line no-unused-vars -- named only so a new policy field reaches the rest check
  const { allowedDomains, deniedDomains, writablePaths, readablePaths, ...rest } = policy
  rest satisfies Record<string, never>
  const write = [...sessionPaths, ...writablePaths].filter(
    (entry, index, all) => all.indexOf(entry) === index && existsSync(entry)
  )
  // A path granted both ways stays read-only under MXC, so writable paths are granted once, as writes.
  const read = [...readablePaths, ...adapterReads].filter(
    (entry, index, all) =>
      all.indexOf(entry) === index &&
      existsSync(entry) &&
      !write.some((writablePath) => isSameOrInside(entry, writablePath))
  )
  return {
    filesystem: { read, write, denyRead: [], denyWrite: [] },
    network: { mode: 'deny' as const }
  } satisfies Pick<SandboxSpec, 'filesystem' | 'network'>
}

/**
 * Prepares the shell sandbox for an Agent that declares an overlay. Returns `undefined`, keeping
 * per-call approval, when the Agent declares none or the MXC backend cannot run on this machine.
 */
export async function prepareDurableSandbox(options: {
  overlay: SandboxOverlay | undefined
  sessionId: string
  cwd: string
  agentDataPath: string
  shellEnv: Readonly<Record<string, string>>
}): Promise<DurableSandbox | undefined> {
  const { overlay, sessionId, cwd, agentDataPath, shellEnv } = options
  if (!overlay) return undefined
  if (isWin) {
    logger.info('Shell sandbox unavailable; keeping per-call shell approval', {
      sessionId,
      reason: 'the shell sandbox is not enabled on native Windows'
    })
    return undefined
  }
  const service = application.get('SandboxService')
  const hostSupport = service.getHostSupport?.()
  if (hostSupport && !hostSupport.supported) {
    logger.info('Shell sandbox unavailable; keeping per-call shell approval', {
      sessionId,
      reason: hostSupport.reason
    })
    return undefined
  }
  const tempRoot = application.getPath('feature.sandbox.temp')
  await mkdir(tempRoot, { recursive: true })
  const temp = await mkdtemp(path.join(tempRoot, 'agent-'))
  const { policy, trustedPath } = (await resolveSandbox(overlay, {
    homeDir: application.getPath('sys.home'),
    sessionPaths: [cwd, agentDataPath, temp],
    logsDir: application.getPath('app.logs'),
    path: shellEnv.PATH
  }))!
  const grants = toMxcGrants(policy, [cwd, agentDataPath, temp], await developerDirectory())
  const spec = (command: string, commandCwd: string, env: Record<string, string>, timeoutSeconds?: number) =>
    ({
      ownerId: sessionId,
      environmentId: 'native',
      runtimeProfileId: 'mxc-command-v1',
      command: { executable: SHELL, args: ['-c', command], cwd: commandCwd, env },
      filesystem: grants.filesystem,
      network: grants.network,
      channel: 'none',
      limits: {
        startupTimeoutMs: 15_000,
        ...(timeoutSeconds === undefined ? {} : { lifetimeMs: Math.ceil(timeoutSeconds * 1000) }),
        stopGraceMs: 100,
        stopTimeoutMs: 5_000,
        cleanupTimeoutMs: 5_000,
        ioDrainTimeoutMs: 1_000,
        ioBufferBytes: 65_536,
        outputBytes: OUTPUT_LIMIT_BYTES
      }
    }) satisfies SandboxSpec & { channel: 'none' }
  const inherited = Object.fromEntries(
    Object.entries(shellEnv).filter(([key]) => ENV_ALLOWLIST.has(key) || key.startsWith('LC_'))
  )
  const environment = (overrides: Record<string, string> | undefined, inherit: boolean) => ({
    ...(inherit ? inherited : {}),
    ...overrides,
    PATH: trustedPath,
    TMPDIR: temp,
    TMP: temp,
    TEMP: temp
  })

  let reason: string | undefined
  try {
    const probe = await service.probe(spec('true', cwd, environment(undefined, true)))
    if (probe.status !== 'ready')
      reason =
        [...probe.requirements.map((item) => item.message), ...probe.checks.map((check) => check.reason ?? '')]
          .filter(Boolean)
          .join('; ') || probe.status
  } catch (error) {
    reason = error instanceof Error ? error.message : String(error)
  }
  if (reason !== undefined) {
    logger.info('Shell sandbox unavailable; keeping per-call shell approval', { sessionId, reason })
    await rm(temp, { recursive: true, force: true })
    return undefined
  }

  const { ExecutionError, err, ok } = await import('@earendil-works/pi-durable/env')
  const failure = (code: ExecutionError['code'], message: string): Result<ShellExecResult, ExecutionError> =>
    err(new ExecutionError(code, message))

  const exec = async (
    base: ExecutionEnv,
    command: string | readonly string[],
    execOptions: ShellExecOptions | undefined,
    context: Context
  ): Promise<Result<ShellExecResult, ExecutionError>> => {
    if (typeof command !== 'string') return failure('spawn_error', 'The shell sandbox runs shell commands only')
    const signal = context.abortSignal
    if (signal?.aborted) return failure('aborted', 'aborted')
    const commandCwd = execOptions?.cwd ? path.resolve(base.cwd, execOptions.cwd) : base.cwd
    let instance
    try {
      instance = service.start(
        spec(
          command,
          commandCwd,
          environment(execOptions?.env, execOptions?.inheritEnv !== false),
          execOptions?.timeout
        ),
        { signal }
      )
    } catch (error) {
      return failure('spawn_error', error instanceof Error ? error.message : String(error))
    }
    void instance.stdin.end().catch(() => undefined)
    const spill = spillOutput(base, execOptions?.spill, context)
    const forward = async (stream: AsyncIterable<Uint8Array>, name: 'stdout' | 'stderr') => {
      const decoder = new TextDecoder()
      const emit = (text: string) => {
        if (text) execOptions?.onOutput?.(text, context, { stream: name })
      }
      for await (const chunk of stream) {
        emit(decoder.decode(chunk, { stream: true }))
        spill.record(chunk)
      }
      emit(decoder.decode())
    }
    const [completion] = await Promise.all([
      instance.completion,
      forward(instance.stdout, 'stdout'),
      forward(instance.stderr, 'stderr')
    ])
    const spilled = await spill.finish()
    if (spilled.error) return failure('unknown', `Failed to preserve complete shell output: ${spilled.error.message}`)
    const result = toResult(completion, execOptions?.timeout)
    if (spilled.path === undefined) return result
    if (result.ok) return ok({ ...result.value, spillPath: spilled.path })
    result.error.spillPath = spilled.path
    return result
  }

  // Mirrors the host environment: past either threshold, the complete output goes to a host temp file.
  const spillOutput = (base: ExecutionEnv, thresholds: ShellExecOptions['spill'], context: Context) => {
    let bytes = 0
    let newlines = 0
    let lastByte = 0x0a
    const prefix: Uint8Array[] = []
    let file: FileHandle | undefined
    let filePath: string | undefined
    let error: Error | undefined
    let chain = Promise.resolve()
    const write = async (chunk: Uint8Array) => {
      if (error || !thresholds || chunk.length === 0) return
      if (!file) {
        bytes += chunk.length
        for (const byte of chunk) if (byte === 0x0a) newlines++
        lastByte = chunk[chunk.length - 1]
        prefix.push(chunk)
        if (bytes <= thresholds.afterBytes && newlines + (lastByte === 0x0a ? 0 : 1) <= thresholds.afterLines) return
        const created = await base.createTempFile({ prefix: 'pi-output-', suffix: '.log' }, context)
        if (!created.ok) throw created.error
        filePath = created.value
        file = await open(filePath, 'a')
        for (const queued of prefix.splice(0)) await file.write(queued)
        return
      }
      await file.write(chunk)
    }
    return {
      record: (chunk: Uint8Array) => {
        chain = chain
          .then(() => write(chunk))
          .catch((cause: unknown) => {
            error = cause instanceof Error ? cause : new Error(String(cause))
          })
      },
      finish: async () => {
        await chain
        await file?.close()
        return { path: filePath, error }
      }
    }
  }

  const toResult = (
    completion: SandboxCompletion,
    timeoutSeconds: number | undefined
  ): Result<ShellExecResult, ExecutionError> => {
    const issue = completion.issues.map((item) => item.message).join('; ')
    switch (completion.reason) {
      case 'exited': {
        const { exitCode, signal } = completion.target
        const signalNumber = signal ? constants.signals[signal as keyof typeof constants.signals] : undefined
        return ok({ exitCode: exitCode ?? (signalNumber === undefined ? 1 : 128 + signalNumber) })
      }
      case 'cancelled':
        return failure('aborted', 'aborted')
      case 'limit':
        return completion.issues.some((item) => item.code === 'LIMIT_EXCEEDED')
          ? failure('unknown', `The command printed more than ${OUTPUT_LIMIT_BYTES} bytes, so the sandbox stopped it`)
          : failure('timeout', `Command timed out after ${timeoutSeconds} seconds`)
      case 'startup-error':
        return failure('spawn_error', `The shell sandbox could not start the command: ${issue}`)
      default:
        return failure('unknown', `The shell sandbox stopped the command: ${issue || completion.reason}`)
    }
  }

  const contained = (base: ExecutionEnv): ExecutionEnv =>
    new Proxy(base, {
      get: (target, property) => {
        if (property === 'exec') return (...args: Parameters<ExecutionEnv['exec']>) => exec(target, ...args)
        const value = Reflect.get(target, property, target)
        return typeof value === 'function' ? value.bind(target) : value
      }
    })
  const withContainedEnv = (api: ToolExecutionApi): ToolExecutionApi =>
    api.env === undefined
      ? api
      : new Proxy(api, {
          get: (target, property) => {
            if (property === 'env') return contained(target.env!)
            const value = Reflect.get(target, property, target)
            return typeof value === 'function' ? value.bind(target) : value
          }
        })

  return {
    wrapBash(tool) {
      const properties = tool.parameters.properties as Record<string, object>
      return {
        ...tool,
        description: `${tool.description} ${GUIDANCE}`,
        parameters: {
          ...tool.parameters,
          properties: {
            ...properties,
            dangerouslyDisableSandbox: {
              type: 'boolean',
              description: 'Run this command outside the sandbox. Cherry Studio asks the user to approve it.'
            }
          }
        },
        execute: (args, api, context) =>
          runsInSandbox({ toolName: 'Bash', input: args, sandboxed: true })
            ? tool.execute(args, withContainedEnv(api), context)
            : tool.execute(args, api, context)
      }
    },
    trustedPath: (value) => trustedSandboxPath(value, grants.filesystem.write),
    close: () => rm(temp, { recursive: true, force: true })
  }
}

// On macOS, /usr/bin/git and similar tools are xcrun stubs that load the selected developer tools.
async function developerDirectory(): Promise<string[]> {
  if (!isMac) return []
  try {
    const { stdout } = await promisify(execFile)('/usr/bin/xcode-select', ['-p'], { timeout: 5_000 })
    const selected = stdout.trim()
    return [selected.endsWith('/Contents/Developer') ? path.dirname(selected) : selected]
  } catch {
    return []
  }
}
