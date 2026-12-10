import { composeHooks as composePortableHooks } from '@cherrystudio/model-runtime/runtime'
import { loggerService } from '@logger'

import type { AgentLoopHooks } from '../loop/types'

const logger = loggerService.withContext('composeHooks')

export function composeHooks(parts: ReadonlyArray<Partial<AgentLoopHooks>>): AgentLoopHooks {
  return composePortableHooks(parts, logger)
}
