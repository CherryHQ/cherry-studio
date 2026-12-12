import { jsonModelField } from '@cherrystudio/agent-runtime-acp/profile'
import type { AcpHarnessAdapter } from '@cherrystudio/agent-runtime-acp/v1'

import { projectFactoryToolCall } from './tools'

export const factoryAcpAdapter: AcpHarnessAdapter = {
  projectToolCall: projectFactoryToolCall
}

export const factoryModelProfile = jsonModelField('factory-settings', 'sessionDefaultSettings', 'model')

export { readFactoryAccount, readFactorySubscriptionUsage } from './accountUsage'
