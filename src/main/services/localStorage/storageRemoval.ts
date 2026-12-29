import fs from 'node:fs/promises'
import path from 'node:path'

import { application } from '@application'
import { PluginError, PluginErrorCode } from '@cherrystudio/plugin-sdk'
import { containsResolvedPath, resolvePathVariantsSafe } from '@data/services/AgentWorkspaceEnvironmentService'
import { overlapsClaims, resolveStorageRoots, storageClaims } from '@main/ai/agents/workspaceStoragePaths'
import { isNodeError } from '@main/services/cacheCleanup'
import { IpcError } from '@shared/ipc/errors/IpcError'
import { localStorageErrorCodes } from '@shared/ipc/errors/localStorage'
import type { InputFor } from '@shared/ipc/types'

import { storageOwner } from './inventory'

function mapPluginStorageError(error: unknown): never {
  if (error instanceof PluginError) {
    if (error.code === PluginErrorCode.NOT_FOUND) {
      throw new IpcError(localStorageErrorCodes.TARGET_NOT_FOUND, error.message)
    }
    if (error.code === PluginErrorCode.CONFLICT) {
      throw new IpcError(localStorageErrorCodes.TARGET_IN_USE, error.message)
    }
    if (error.code === PluginErrorCode.INVALID_ARGUMENT) {
      throw new IpcError(localStorageErrorCodes.UNSAFE_TARGET, error.message)
    }
  }
  throw error
}

export async function removeOrphanDirectory(input: InputFor<'app.local_storage.remove_orphan_directory'>) {
  const { path: targetPath, pluginId, providerId } = input
  const target = resolvePathVariantsSafe(targetPath)
  const userData = resolvePathVariantsSafe(application.getPath('app.userdata'))
  if (
    !path.isAbsolute(targetPath) ||
    !target.canonical ||
    !userData.canonical ||
    containsResolvedPath(target, userData)
  ) {
    throw new IpcError(localStorageErrorCodes.UNSAFE_TARGET, 'Invalid managed storage path')
  }
  const storage = application.get('AgentWorkspaceStorageService')
  let reservation: ReturnType<typeof storage.reserveRemovalPath>
  try {
    reservation = storage.reserveRemovalPath(targetPath)
  } catch {
    throw new IpcError(localStorageErrorCodes.TARGET_IN_USE, 'Directory is in use')
  }
  try {
    const roots = await resolveStorageRoots()
    const entry = storageOwner(roots, targetPath)
    if (
      !roots.complete ||
      !entry ||
      entry.pluginId !== pluginId ||
      entry.provider.id !== providerId ||
      entry.kind !== 'workspace'
    ) {
      throw new IpcError(localStorageErrorCodes.UNSAFE_TARGET, 'Unknown or ambiguous storage owner')
    }
    const stats = await fs.lstat(targetPath).catch((error: unknown) => {
      if (isNodeError(error, 'ENOENT'))
        throw new IpcError(localStorageErrorCodes.TARGET_NOT_FOUND, 'Directory no longer exists')
      throw new IpcError(localStorageErrorCodes.UNSAFE_TARGET, 'Directory cannot be inspected')
    })
    if (stats.isSymbolicLink() || !stats.isDirectory())
      throw new IpcError(localStorageErrorCodes.UNSAFE_TARGET, 'Invalid directory')
    await application.get('PluginRegistryService').runPluginOperation(pluginId, async (ctx) => {
      const assertCurrent = () => {
        ctx.signal.throwIfAborted()
        if (!roots.isCurrent() || storageOwner(roots, targetPath) !== entry) {
          throw new IpcError(localStorageErrorCodes.UNSAFE_TARGET, 'Storage owner changed')
        }
        const paths = storageClaims()
        if (!reservation.isCurrent() || overlapsClaims(targetPath, paths.map(resolvePathVariantsSafe))) {
          throw new IpcError(localStorageErrorCodes.TARGET_IN_USE, 'Directory is referenced')
        }
        return paths
      }
      const protectedPaths = assertCurrent()
      await entry.provider.removeOrphanDirectory({ path: targetPath, protectedPaths, assertCurrent }, ctx)
    })
  } catch (error) {
    mapPluginStorageError(error)
  } finally {
    reservation()
  }
  application.get('IpcApiService').broadcast('app.local_storage.changed', { reason: 'orphan_removed' })
}
