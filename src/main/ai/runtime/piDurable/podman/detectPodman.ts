import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

import { loggerService } from '@logger'
import type {
  ContainerRuntimeAvailability,
  ContainerSandboxProvider,
  PodmanAvailability,
  SandboxRuntimesStatus
} from '@shared/ai/agentSandbox'

const execFileAsync = promisify(execFile)
const logger = loggerService.withContext('ContainerRuntimeDetect')

const DETECT_TIMEOUT_MS = 5_000
const CACHE_TTL_MS = 30_000

interface CachedAvailability {
  value: ContainerRuntimeAvailability
  expiresAt: number
}

const cache = new Map<ContainerSandboxProvider, CachedAvailability>()

/** Clear cached container runtime detection results (mainly for tests or explicit refresh). */
export function resetContainerRuntimeAvailabilityCache(): void {
  cache.clear()
}

/** @deprecated Use `resetContainerRuntimeAvailabilityCache`. */
export const resetPodmanAvailabilityCache = resetContainerRuntimeAvailabilityCache

async function probeContainerRuntime(
  provider: ContainerSandboxProvider,
  options?: { force?: boolean }
): Promise<ContainerRuntimeAvailability> {
  const now = Date.now()
  const existing = cache.get(provider)
  if (!options?.force && existing && existing.expiresAt > now) {
    return existing.value
  }

  try {
    const { stdout: versionOut } = await execFileAsync(provider, ['--version'], {
      timeout: DETECT_TIMEOUT_MS,
      windowsHide: true
    })
    const version =
      provider === 'podman'
        ? versionOut.trim().replace(/^podman version\s+/i, '') || undefined
        : versionOut
            .trim()
            .replace(/^docker version\s+/i, '')
            .replace(/,.*$/, '')
            .trim() || undefined

    // `info` ensures the container daemon / Podman machine VM / Docker Desktop is actually running.
    const infoArgs = provider === 'podman' ? ['info', '--format', '{{.Host.OS}}'] : ['info', '--format', '{{.OSType}}']
    await execFileAsync(provider, infoArgs, {
      timeout: DETECT_TIMEOUT_MS,
      windowsHide: true
    })

    const result: ContainerRuntimeAvailability = { available: true, version }
    cache.set(provider, { value: result, expiresAt: now + CACHE_TTL_MS })
    return result
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    logger.debug(`${provider} not available`, { error: message })
    const result: ContainerRuntimeAvailability = { available: false, error: message }
    cache.set(provider, { value: result, expiresAt: now + CACHE_TTL_MS })
    return result
  }
}

/**
 * Probe whether `podman` is installed and usable (i.e. `podman info` succeeds, which on
 * macOS/Windows also verifies that the Podman machine VM is running).
 */
export function detectPodmanAvailability(options?: { force?: boolean }): Promise<PodmanAvailability> {
  return probeContainerRuntime('podman', options)
}

/**
 * Probe whether `docker` is installed and usable (i.e. `docker info` succeeds, verifying
 * that the Docker daemon / Docker Desktop is running).
 */
export function detectDockerAvailability(options?: { force?: boolean }): Promise<ContainerRuntimeAvailability> {
  return probeContainerRuntime('docker', options)
}

/** Probe both Podman and Docker availability in parallel. */
export async function detectSandboxRuntimes(options?: { force?: boolean }): Promise<SandboxRuntimesStatus> {
  const [podman, docker] = await Promise.all([detectPodmanAvailability(options), detectDockerAvailability(options)])
  return { podman, docker }
}
