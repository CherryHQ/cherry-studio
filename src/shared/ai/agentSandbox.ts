import * as z from 'zod'

/** Default OCI image used when running Pi Durable inside a container sandbox. */
export const DEFAULT_SANDBOX_IMAGE = 'docker.io/library/node:22-slim'

/** @deprecated Use `DEFAULT_SANDBOX_IMAGE`. Kept for backwards compatibility. */
export const DEFAULT_PODMAN_IMAGE = DEFAULT_SANDBOX_IMAGE

/** Container-side root where the session workspace is bind-mounted. */
export const PODMAN_WORKSPACE_MOUNT = '/workspace'

/** Container-side root where additional host folders are bind-mounted. */
export const PODMAN_EXTRA_MOUNTS_ROOT = '/mnt'

/** Container-side root where read-only skill folders are bind-mounted. */
export const PODMAN_SKILLS_MOUNT_ROOT = '/skills'

export const CONTAINER_SANDBOX_PROVIDERS = ['podman', 'docker'] as const
export type ContainerSandboxProvider = (typeof CONTAINER_SANDBOX_PROVIDERS)[number]

export const DEFAULT_WORK_AGENT_RUNTIMES = ['pi-durable', 'pi', 'claude-code'] as const
export type DefaultWorkAgentRuntime = (typeof DEFAULT_WORK_AGENT_RUNTIMES)[number]

export const DEFAULT_SANDBOX_MODES = ['auto', 'none', 'podman', 'docker'] as const
export type DefaultSandboxMode = (typeof DEFAULT_SANDBOX_MODES)[number]

export const AgentSandboxMountSchema = z.strictObject({
  /** Host filesystem directory to bind-mount into the container. */
  hostPath: z.string().min(1),
  /** Optional container mount target (defaults to `/mnt/<basename>`). */
  containerPath: z.string().min(1).optional(),
  /** Mount read-only inside the container (default false). */
  readOnly: z.boolean().optional()
})
export type AgentSandboxMount = z.infer<typeof AgentSandboxMountSchema>

export const AgentPodmanSandboxSchema = z.strictObject({
  /** When true, run Pi Durable tool execution inside a container sandbox. */
  enabled: z.boolean(),
  /** Container image with Node.js available (default: `DEFAULT_SANDBOX_IMAGE`). */
  image: z.string().min(1).optional(),
  /** Additional host directories mounted into the container alongside the session workspace. */
  mounts: z.array(AgentSandboxMountSchema).optional(),
  /** Network mode: `'none'` disables container networking; `'default'` uses the engine's default network. */
  network: z.enum(['none', 'default']).optional()
})
export type AgentPodmanSandbox = z.infer<typeof AgentPodmanSandboxSchema>

export const AgentSandboxConfigSchema = z.strictObject({
  provider: z.enum(CONTAINER_SANDBOX_PROVIDERS),
  enabled: z.boolean(),
  image: z.string().min(1).optional(),
  mounts: z.array(AgentSandboxMountSchema).optional(),
  network: z.enum(['none', 'default']).optional()
})
export type AgentSandboxConfig = z.infer<typeof AgentSandboxConfigSchema>

export interface ContainerRuntimeAvailability {
  available: boolean
  version?: string
  error?: string
}

export type PodmanAvailability = ContainerRuntimeAvailability

export interface SandboxRuntimesStatus {
  podman: ContainerRuntimeAvailability
  docker: ContainerRuntimeAvailability
}

/** Resolve whether an agent's configuration enables container sandboxing (Podman or Docker). */
export function isContainerSandboxEnabled(sandbox: AgentSandboxConfig | undefined | null): boolean {
  return (sandbox?.provider === 'podman' || sandbox?.provider === 'docker') && sandbox.enabled === true
}

/** Resolve the active container sandbox provider when enabled, or `undefined` when disabled. */
export function getActiveContainerSandboxProvider(
  sandbox: AgentSandboxConfig | undefined | null
): ContainerSandboxProvider | undefined {
  return isContainerSandboxEnabled(sandbox) ? sandbox!.provider : undefined
}

/** @deprecated Use `isContainerSandboxEnabled`. */
export const isPodmanSandboxEnabled = isContainerSandboxEnabled

/** Build a normalized container sandbox config object for persistence. */
export function buildContainerSandboxConfig(input: {
  provider?: ContainerSandboxProvider
  enabled: boolean
  image?: string
  mounts?: readonly AgentSandboxMount[]
  network?: 'none' | 'default'
}): AgentSandboxConfig {
  const image = input.image?.trim()
  const mounts = (input.mounts ?? [])
    .map((mount) => ({
      hostPath: mount.hostPath.trim(),
      ...(mount.containerPath?.trim() ? { containerPath: mount.containerPath.trim() } : {}),
      ...(mount.readOnly ? { readOnly: true } : {})
    }))
    .filter((mount) => mount.hostPath.length > 0)

  return {
    provider: input.provider ?? 'podman',
    enabled: input.enabled,
    ...(image && image !== DEFAULT_SANDBOX_IMAGE ? { image } : {}),
    ...(mounts.length > 0 ? { mounts } : {}),
    ...(input.network ? { network: input.network } : {})
  }
}

/** @deprecated Use `buildContainerSandboxConfig`. */
export const buildPodmanSandboxConfig = buildContainerSandboxConfig
