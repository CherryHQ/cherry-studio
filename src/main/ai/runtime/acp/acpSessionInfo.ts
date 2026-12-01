import { acpAuthMethods, type AcpInitializeResponse } from '@cherrystudio/agent-runtime-acp/v1'
import type { LocalAgentProtocolInfo } from '@shared/ai/localAgent'

export function acpProtocolInfo(response: AcpInitializeResponse): LocalAgentProtocolInfo {
  let agent: LocalAgentProtocolInfo['agent']
  if (response.agentInfo) {
    agent = {
      name: response.agentInfo.name,
      version: response.agentInfo.version
    }
    if (response.agentInfo.title) agent.title = response.agentInfo.title
  }
  return {
    protocolVersion: response.protocolVersion,
    agent,
    capabilities: response.agentCapabilities ?? {},
    authMethods: acpAuthMethods(response),
    verified: ['handshake']
  }
}
