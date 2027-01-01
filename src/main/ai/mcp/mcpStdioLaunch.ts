import type { LoggerService } from '@logger'
import { mcpPackageService } from '@main/ai/mcp/McpPackageService'
import { mergeEnvironment } from '@main/utils/env'
import { getShellEnv } from '@main/utils/shellEnv'
import type { McpServer } from '@shared/data/types/mcpServer'

import {
  buildStdioEnvironment,
  type LaunchCommand,
  type LaunchResolutionCache,
  resolveLaunchCommand
} from './mcpLaunch'

export interface ResolvedStdioLaunch {
  readonly launch: LaunchCommand
  readonly loginShellEnv: Record<string, string>
  readonly serverEnv: Record<string, string>
}

function awaitWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) {
    void promise.catch(() => {})
    return Promise.reject(signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'))
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      }
    )
  })
}

/** Resolves the exact command inputs shared by dry-runs and real stdio transports. */
export async function resolveStdioLaunch({
  server,
  args,
  logger,
  signal,
  resolutionCache
}: {
  server: McpServer
  args: string[]
  logger: LoggerService
  signal?: AbortSignal
  resolutionCache?: LaunchResolutionCache
}): Promise<ResolvedStdioLaunch> {
  let command = server.command ?? ''
  signal?.throwIfAborted()
  let launchArgs = args
  let packageEnv: Record<string, string> | undefined

  if (server.dxtPath) {
    const resolvedConfig = mcpPackageService.getResolvedMcpConfig(server.dxtPath)
    if (resolvedConfig) {
      command = resolvedConfig.command
      launchArgs = resolvedConfig.args
      packageEnv = resolvedConfig.env
      logger.debug('Using resolved package config', { command, args: launchArgs })
    } else {
      logger.warn('Failed to resolve package config, falling back to manifest values')
    }
  }

  // Join the shared startup login-shell capture (and its process.env fallback) rather than spawning
  // a separate unshared shell per signalled connection, while still allowing this caller to abort its wait.
  signal?.throwIfAborted()
  const loginShellEnv = await awaitWithSignal(getShellEnv(), signal)
  const serverEnv = mergeEnvironment(server.env, packageEnv)
  const launch = await resolveLaunchCommand({
    command,
    args: launchArgs,
    registryUrl: server.registryUrl,
    loginShellEnv: buildStdioEnvironment(loginShellEnv, serverEnv),
    logger,
    signal,
    resolutionCache
  })
  return { launch, loginShellEnv, serverEnv }
}
