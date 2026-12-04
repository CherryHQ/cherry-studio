export const OFFICIAL_RELAY_ORIGINS = {
  cn: 'https://cherry-studio-relay.cherryai.com.cn',
  global: 'https://cherry-studio-relay.cherryai.com'
} as const

export function isOfficialRelayOrigin(origin: string) {
  return Object.values<string>(OFFICIAL_RELAY_ORIGINS).includes(origin)
}
