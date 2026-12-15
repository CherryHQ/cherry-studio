import * as z from 'zod'

import { PLUGIN_GRANT_PERMISSIONS } from '@cherrystudio/plugin-sdk'

const EXACT_PUBLIC_HOSTNAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/

/** Returns true only for exact, non-wildcard, public multi-label DNS hostnames (no IPs or localhost). */
export function isExactPublicHostname(raw: string): boolean {
  if (typeof raw !== 'string') return false
  const host = raw.trim().toLowerCase()
  if (!host || host.length > 253 || host === 'localhost') return false
  if (!EXACT_PUBLIC_HOSTNAME_RE.test(host)) return false
  const labels = host.split('.')
  // Reject IPv4 dotted literals and numeric/hex shorthand labels.
  if (labels.every((label) => /^(?:\d+|0x[0-9a-f]+)$/.test(label))) return false
  return !/^\d+$/.test(labels[labels.length - 1])
}

export const pluginGrantPermissionSchema = z.enum(PLUGIN_GRANT_PERMISSIONS)

export const pluginApprovedHostSchema = z
  .string()
  .trim()
  .toLowerCase()
  .refine(isExactPublicHostname, 'Expected an exact public hostname')

export const pluginGrantsSnapshotSchema = z
  .object({
    schemaVersion: z.literal(1),
    permissions: z.array(pluginGrantPermissionSchema),
    networkHosts: z.array(pluginApprovedHostSchema),
    grantedVersion: z.string().min(1)
  })
  .strict()
