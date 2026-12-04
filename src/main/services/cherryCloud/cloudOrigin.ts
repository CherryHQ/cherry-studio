export const CLOUD_API_ORIGINS = {
  cn: 'https://cloud.cherryai.com.cn',
  global: 'https://cloud.cherryai.com'
} as const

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
