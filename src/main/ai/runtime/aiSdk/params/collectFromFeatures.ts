import type { StopCondition, ToolSet } from 'ai'

import type { AiPlugin } from '@cherrystudio/model-runtime/runtime'
import { collectFromFeatures as collectPortableFromFeatures } from '@cherrystudio/model-runtime/runtime'
import { loggerService } from '@logger'

import type { AgentLoopHooks } from '../loop/types'
import type { RequestFeature } from './feature'
import type { RequestScope } from './scope'

const logger = loggerService.withContext('collectFromFeatures')

export interface FeatureContributions {
  modelAdapters: AiPlugin[]
  hookParts: Array<Partial<AgentLoopHooks>>
  stopConditions: StopCondition<ToolSet>[]
}

export function collectFromFeatures(scope: RequestScope, features: readonly RequestFeature[]): FeatureContributions {
  return collectPortableFromFeatures<RequestScope, AiPlugin, AgentLoopHooks>(scope, features, logger)
}
