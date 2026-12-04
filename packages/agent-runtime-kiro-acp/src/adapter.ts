import { acpConfigRecord } from '@cherrystudio/agent-runtime-acp/profile'
import type { AcpHarnessAdapter } from '@cherrystudio/agent-runtime-acp/v1'

export { type KiroQuotaIdentity, readKiroSubscriptionUsage } from './accountUsage'
export { kiroInstaller } from './cli'

export const kiroAcpAdapter: AcpHarnessAdapter = {
  bind: () => ({
    describeCommand: ({ _meta }) => (acpConfigRecord(_meta?.kiro)?.type === 'skill' ? { skill: true } : undefined)
  })
}
