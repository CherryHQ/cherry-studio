export const officialRelayOrigins = {
  cn: 'https://cherry-studio-relay.cherryai.com.cn',
  global: 'https://cherry-studio-relay.cherryai.com'
} as const

export type RelayAdmissionFailure = 'sign_in_required' | 'entitlement_required' | 'unavailable'

export class RelayAdmissionError extends Error {
  constructor(readonly status: RelayAdmissionFailure) {
    super(status)
  }
}

export interface OfficialRelayRoute {
  origin: string
  getAccessGrant(signal: AbortSignal): Promise<string>
  invalidateAccessGrant(grant: string): void
}
