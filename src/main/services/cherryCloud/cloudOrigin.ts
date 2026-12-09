const OFFICIAL_CLOUD_API_ORIGINS = {
  cn: 'https://cloud.cherryai.com.cn',
  global: 'https://cloud.cherryai.com'
} as const

/** The official origins, or `cn=<origin>,global=<origin>` from the build for a local stack. */
function cloudApiOrigins(): { readonly cn: string; readonly global: string } {
  const configured = import.meta.env.MAIN_VITE_CHERRY_CLOUD_REGION_ORIGINS?.trim()
  if (!configured) return OFFICIAL_CLOUD_API_ORIGINS
  const entries = Object.fromEntries(
    configured.split(',').map((entry) => {
      const [edition = '', origin = ''] = entry.split('=').map((part) => part.trim())
      return [edition, new URL(origin).origin]
    })
  )
  if (!entries.cn || !entries.global) throw new Error('MAIN_VITE_CHERRY_CLOUD_REGION_ORIGINS needs cn and global')
  return { cn: entries.cn, global: entries.global }
}

export const CLOUD_API_ORIGINS = cloudApiOrigins()

export function getAccountEdition(origin: string | undefined): keyof typeof CLOUD_API_ORIGINS | undefined {
  if (origin === CLOUD_API_ORIGINS.cn) return 'cn'
  if (origin === CLOUD_API_ORIGINS.global) return 'global'
  return undefined
}

export function resolveConfiguredCloudOrigin(): string | undefined {
  const configuredOrigin = import.meta.env.MAIN_VITE_CHERRY_CLOUD_API_ORIGIN?.trim()
  return configuredOrigin ? new URL(configuredOrigin).origin : undefined
}

export function getTrustedStoredCloudOrigin(origin: string | undefined): string | undefined {
  if (!origin) return undefined
  const configuredOrigin = resolveConfiguredCloudOrigin()
  const trusted = configuredOrigin ? origin === configuredOrigin : getAccountEdition(origin) !== undefined
  return trusted ? origin : undefined
}
