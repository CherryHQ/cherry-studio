import path from 'node:path'

import { application } from '@application'
import {
  agentWorkspaceEnvironmentService,
  type AgentWorkspaceEnvironmentDetail,
  containsResolvedPath,
  resolvePathVariantsSafe
} from '@data/services/AgentWorkspaceEnvironmentService'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { loggerService } from '@logger'
import { workspaceEnvironmentService } from '@main/ai/agents/WorkspaceEnvironmentService'
import { resolveStorageRoots, storageClaims } from '@main/ai/agents/workspaceStoragePaths'
import type {
  LocalStorageEnvironmentsSnapshot,
  LocalStorageEnvironmentStatus,
  LocalStorageManagedEnvironment,
  LocalStorageOrphanDirectory
} from '@shared/types/localStorage'

import { inspectEnvironmentPathStatus } from './environmentActivity'
import { mapInventory, measureDirectory, storageOwner } from './inventory'

const logger = loggerService.withContext('WorkspaceInventory')

type ResolvedPathVariants = ReturnType<typeof resolvePathVariantsSafe>

export async function listEnvironments(): Promise<LocalStorageEnvironmentsSnapshot> {
  const roots = await resolveStorageRoots()
  const details = agentWorkspaceEnvironmentService.listAllActiveWithDetails()
  const workspaces = agentWorkspaceService.listStorageClaims()
  const workspaceVariants = workspaces.map((ws) => resolvePathVariantsSafe(ws.path))

  const environments = await mapInventory(details, (env) => inspectSingleEnvironment(env, workspaceVariants))

  const excludedPaths = storageClaims()
  const registry = application.get('PluginRegistryService')
  const storageService = application.get('AgentWorkspaceStorageService')

  let complete = roots.complete
  const orphanBatches = await Promise.all(
    roots.workspaces.map((entry) =>
      registry
        .runPluginOperation(entry.pluginId, (ctx) => entry.provider.scanOrphanDirectories({ excludedPaths }, ctx))
        .then((orphanPaths) =>
          orphanPaths
            .filter((p) => {
              if (storageOwner(roots, p) === entry) return true
              complete = false
              return false
            })
            .map((orphanPath) => ({ pluginId: entry.pluginId, providerId: entry.provider.id, orphanPath }))
        )
        .catch((error: unknown) => {
          complete = false
          logger.warn('Failed to scan orphan directories via plugin provider', {
            pluginId: entry.pluginId,
            error
          })
          return []
        })
    )
  )
  const orphanEntries = orphanBatches
    .flat()
    .filter(({ orphanPath }) => !storageService.hasOverlappingReservation(orphanPath))
    .sort((a, b) => a.orphanPath.localeCompare(b.orphanPath))
  const orphanDirectories: LocalStorageOrphanDirectory[] = await mapInventory(
    orphanEntries,
    async ({ orphanPath, pluginId, providerId }) => ({
      pluginId,
      providerId,
      name: path.basename(orphanPath),
      path: orphanPath,
      ...(await measureDirectory(orphanPath))
    })
  )

  return {
    completeness: complete && roots.isCurrent() ? 'complete' : 'partial',
    environmentRoots: roots.activeRoots,
    environments,
    orphanDirectories
  }
}

async function inspectSingleEnvironment(
  env: AgentWorkspaceEnvironmentDetail,
  workspaceVariants: readonly ResolvedPathVariants[]
): Promise<LocalStorageManagedEnvironment> {
  const pathStatus = await inspectEnvironmentPathStatus(env.path)
  const { sizeBytes, sizeCompleteness } =
    pathStatus === 'exists'
      ? await measureDirectory(env.path)
      : pathStatus === 'missing'
        ? { sizeBytes: 0, sizeCompleteness: 'complete' as const }
        : { sizeBytes: null, sizeCompleteness: 'partial' as const }

  const label = await workspaceEnvironmentService
    .describeEnvironmentLabel(env.id, env.pluginId, env.provisionerId)
    .catch(() => null)

  let claimedByWorkspace = false
  if (pathStatus !== 'inaccessible' && workspaceVariants.length > 0) {
    const envVariants = resolvePathVariantsSafe(env.path)
    claimedByWorkspace = !envVariants.canonical || workspaceVariants.some((ws) => containsResolvedPath(envVariants, ws))
  }
  let inUse = env.boundSessions.length > 0 || claimedByWorkspace || agentWorkspaceEnvironmentService.isReleasing(env.id)

  let releaseAvailable = false
  let risks: LocalStorageManagedEnvironment['risks'] = []

  if (!inUse && pathStatus === 'exists') {
    try {
      const inspection = await workspaceEnvironmentService.inspectRelease(env.id)
      inUse = inspection.inUse
      releaseAvailable = inspection.available
      risks = inspection.risks
    } catch (error) {
      logger.warn(`Failed to inspect release status for environment ${env.id}`, { error })
      releaseAvailable = false
    }
  }

  let status: LocalStorageEnvironmentStatus
  if (inUse) status = 'in_use'
  else if (pathStatus === 'missing') status = 'missing'
  else if (pathStatus === 'inaccessible') status = 'inaccessible'
  else if (!releaseAvailable) status = 'unavailable'
  else if (risks.length > 0) status = 'risky'
  else status = 'safe'

  return {
    id: env.id,
    name: env.name,
    label,
    path: env.path,
    pluginId: env.pluginId,
    workspaceName: env.workspaceName,
    workspacePath: env.workspacePath,
    pathStatus,
    sizeBytes,
    sizeCompleteness,
    claimedByWorkspace,
    boundSessions: env.boundSessions,
    status,
    risks
  }
}
