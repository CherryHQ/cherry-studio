import * as z from 'zod'

import {
  isPluginGrantPermission,
  PLUGIN_GRANT_PERMISSIONS,
  PLUGIN_NON_NETWORK_GRANT_PERMISSIONS,
  type PluginGrantPermission,
  type PluginGrantsSnapshot
} from '@cherrystudio/plugin-sdk'
import { isExactPublicHostname } from '@shared/utils/pluginGrants'

const rawStoredPluginGrantsShapeSchema = z
  .object({
    schemaVersion: z.literal(1),
    permissions: z.array(z.string()),
    networkHosts: z.array(z.string()),
    grantedVersion: z.string().min(1)
  })
  .strict()

export interface ParsedStoredPluginGrants {
  readonly grants: PluginGrantsSnapshot | null
  readonly droppedPermissions: readonly string[]
  readonly invalid: boolean
}

/**
 * Safely parses stored `grants_json` from SQLite:
 * - Returns `grants: null` with `invalid: true` if structure or `schemaVersion` is corrupted.
 * - Filters deprecated/unknown permission strings into `droppedPermissions` without discarding valid grants.
 */
export function parseStoredPluginGrants(raw: unknown): ParsedStoredPluginGrants {
  if (raw === null || raw === undefined) {
    return { grants: null, droppedPermissions: [], invalid: false }
  }
  const shape = rawStoredPluginGrantsShapeSchema.safeParse(raw)
  if (!shape.success) {
    return { grants: null, droppedPermissions: [], invalid: true }
  }

  const permissions = new Set<PluginGrantPermission>()
  const droppedPermissions: string[] = []
  for (const perm of shape.data.permissions) {
    if (isPluginGrantPermission(perm)) {
      permissions.add(perm)
    } else if (!droppedPermissions.includes(perm)) {
      droppedPermissions.push(perm)
    }
  }

  const networkHosts = new Set<string>()
  for (const host of shape.data.networkHosts) {
    const normalized = host.trim().toLowerCase()
    if (isExactPublicHostname(normalized)) {
      networkHosts.add(normalized)
    }
  }

  return {
    grants: {
      schemaVersion: 1,
      permissions: [...permissions].sort(),
      networkHosts: [...networkHosts].sort(),
      grantedVersion: shape.data.grantedVersion
    },
    droppedPermissions,
    invalid: false
  }
}

export interface RequestedPluginGrants {
  readonly permissions: readonly PluginGrantPermission[]
  readonly networkHosts: readonly string[]
}

export function computeRequestedGrants(declared: {
  readonly permissions?: readonly PluginGrantPermission[]
  readonly networkHosts: readonly string[]
}): RequestedPluginGrants {
  const networkHosts = [...new Set(declared.networkHosts)].sort()
  if (declared.permissions !== undefined) {
    return {
      permissions: [...new Set(declared.permissions)].sort(),
      networkHosts
    }
  }
  const defaults =
    networkHosts.length > 0
      ? ([...PLUGIN_GRANT_PERMISSIONS] as PluginGrantPermission[])
      : ([...PLUGIN_NON_NETWORK_GRANT_PERMISSIONS] as PluginGrantPermission[])
  return {
    permissions: defaults.sort(),
    networkHosts
  }
}

export interface DiffedPluginGrants {
  readonly grantedPermissions: readonly PluginGrantPermission[]
  readonly pendingPermissions: readonly PluginGrantPermission[]
  readonly grantedNetworkHosts: readonly string[]
  readonly pendingNetworkHosts: readonly string[]
  readonly grantedVersion: string | null
}

/**
 * Computes effective runtime grants (`requested ∩ granted`) plus any pending
 * declarations that require explicit user consent (`requested \ granted`).
 */
export function diffPluginGrants(
  requested: RequestedPluginGrants,
  granted: PluginGrantsSnapshot | null
): DiffedPluginGrants {
  if (!granted) {
    return {
      grantedPermissions: [],
      pendingPermissions: [...requested.permissions],
      grantedNetworkHosts: [],
      pendingNetworkHosts: [...requested.networkHosts],
      grantedVersion: null
    }
  }

  const grantedPermSet = new Set(granted.permissions)
  const grantedHostSet = new Set(granted.networkHosts)
  const grantedPermissions: PluginGrantPermission[] = []
  const pendingPermissions: PluginGrantPermission[] = []
  for (const perm of requested.permissions) {
    if (grantedPermSet.has(perm)) grantedPermissions.push(perm)
    else pendingPermissions.push(perm)
  }

  const grantedNetworkHosts: string[] = []
  const pendingNetworkHosts: string[] = []
  for (const host of requested.networkHosts) {
    if (grantedHostSet.has(host)) grantedNetworkHosts.push(host)
    else pendingNetworkHosts.push(host)
  }

  return {
    grantedPermissions,
    pendingPermissions,
    grantedNetworkHosts,
    pendingNetworkHosts,
    grantedVersion: granted.grantedVersion
  }
}
