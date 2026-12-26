import { agentService } from '@data/services/AgentService'
import { resolveSessionAgentSettings } from '@data/services/paSettings'
import { runtimeDriverRegistry } from '@main/ai/runtime/registry'

export class AttachmentCapabilityError extends Error {
  constructor() {
    super('The selected executor cannot read the selected attachments. Ask before assigning a different executor.')
  }
}

export function assertMaterialReader(sessionId: string, agentId: string) {
  const owner = agentService.getAgent(agentId)
  if (!owner) throw new AttachmentCapabilityError()
  const driver = runtimeDriverRegistry.getAgentSessionDriver(owner.type)
  if (!driver?.canReadDelegatedAttachments?.(sessionId, resolveSessionAgentSettings(sessionId, owner).agent))
    throw new AttachmentCapabilityError()
}
