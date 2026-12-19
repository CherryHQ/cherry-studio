import type { JobKind } from '../core/decisions'
import { allowRequest } from '../core/subagents/subagentDecisions'
import type { BehaviorHandlers, JobHandler } from '../ports/harness'
import type { HostPorts } from '../ports/host'
import { type Entries, entries } from './entries'
import { gateHandlers } from './gate'
import { idleDriver } from './jobs/idleDriver'
import { subagentReport } from './jobs/subagentReport'
import { lifecycleHandlers } from './lifecycle'
import { goalTools } from './tools/goal'
import { interactionTools } from './tools/interaction'
import { recallTool } from './tools/recall'
import { subagentTools } from './tools/subagents'

/** Native tools and callbacks are bound as one complete set before recovery starts. */
export function createBehavior(host: HostPorts): Required<BehaviorHandlers> & { entries: Entries } {
  return {
    tools: [...goalTools(host), ...subagentTools(host), ...interactionTools(host), recallTool()],
    jobs: new Map<JobKind, JobHandler>([
      ['idle-driver', idleDriver(host)],
      ['subagent-report', subagentReport(host)]
    ]),
    gate: gateHandlers(host),
    meter: { allow: (_thread, requests, lineage) => allowRequest(requests, lineage) },
    lifecycle: lifecycleHandlers(host),
    entries: entries(host)
  }
}
