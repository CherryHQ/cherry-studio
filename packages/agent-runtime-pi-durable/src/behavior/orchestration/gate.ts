import { answerVerdict, ASK_WITHDRAWN, repeatBlock } from '../core/approval/approval'
import { offloadPlan } from '../core/context/offload'
import { keys } from '../core/keys'
import type { GateHandlers } from '../ports/harness'
import type { HostPorts } from '../ports/host'
import { storedMarker } from './output'

export function gateHandlers(host: HostPorts): GateHandlers {
  return {
    async before(call, facts, ports) {
      const repeated = repeatBlock(call, facts)
      if (repeated !== undefined) return { block: repeated }
      try {
        const answer = await host
          .forThread(call.thread)
          .approvals.authorize(call, ports.readPlan, (ask) => ports.memory.remember(keys.approvalMemo(call.key), ask))
        if (call.signal.aborted) return { block: ASK_WITHDRAWN }
        return answer.kind === 'block' ? { block: answer.reason } : answerVerdict(answer)
      } catch (error) {
        if (call.signal.aborted) return { block: ASK_WITHDRAWN }
        throw error
      }
    },
    async after(call, result) {
      const name = offloadPlan(call, result, host.settings.offloadThreshold)
      if (name === undefined) return undefined
      const text = await storedMarker(host, { name, content: result.text, key: call.key, tool: call.tool })
      return { ...result, text }
    }
  }
}
