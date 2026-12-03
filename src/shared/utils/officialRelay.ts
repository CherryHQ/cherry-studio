export const officialRelayOrigins = {
  cn: 'https://cherry-studio-relay.cherryai.com.cn',
  global: 'https://cherry-studio-relay.cherryai.com'
} as const

export function isOfficialRelayOrigin(origin: string) {
  return Object.values<string>(officialRelayOrigins).includes(origin)
}
