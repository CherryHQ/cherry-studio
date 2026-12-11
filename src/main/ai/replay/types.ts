import type { ReplayContract as PortableReplayContract } from '@cherrystudio/model-runtime/wire'
import type { EndpointType } from '@shared/data/types/model'

export {
  type ActiveToolStep,
  type AssistantPart,
  type ContinuationDecision,
  maxReplayBinding,
  readReplayBinding,
  type ReplayBinding
} from '@cherrystudio/model-runtime/wire'

export type ReplayContract = PortableReplayContract<EndpointType>
