import { createResponsesDeveloperRoleRetry } from '@cherrystudio/model-runtime/retry'

import { CLAUDE_CODE_RUNTIME_CONTEXT_PREFIX } from '../../../steerReminder'

export const responsesDeveloperRoleRetry = createResponsesDeveloperRoleRetry(CLAUDE_CODE_RUNTIME_CONTEXT_PREFIX)
