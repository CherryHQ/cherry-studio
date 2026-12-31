import type { StopCondition, ToolSet } from 'ai'

import type { AgentLoopHooks } from '../types/aiSdk'

export interface RequestFeature<TScope, TAdapter = unknown, THooks = AgentLoopHooks> {
  readonly name: string
  applies?(scope: TScope): boolean
  contributeModelAdapters?(scope: TScope): TAdapter[]
  contributeHooks?(scope: TScope): Partial<THooks>
  contributeStopConditions?(scope: TScope): StopCondition<ToolSet>[]
}
