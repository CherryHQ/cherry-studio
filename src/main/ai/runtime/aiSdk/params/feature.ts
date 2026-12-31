import type { AiPlugin } from '@cherrystudio/model-runtime/runtime'
import type { RequestFeature as PortableRequestFeature } from '@cherrystudio/model-runtime/runtime'

import type { AgentLoopHooks } from '../loop/types'
import type { RequestScope } from './scope'

export type RequestFeature = PortableRequestFeature<RequestScope, AiPlugin<any, any>, AgentLoopHooks>
