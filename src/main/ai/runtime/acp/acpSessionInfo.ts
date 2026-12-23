import { acpAuthMethods, type AcpInitializeResponse } from '@cherrystudio/agent-runtime-acp/v1'
import type { LocalAgentProtocolInfo } from '@shared/ai/localAgent'

export function acpPublicAuthMethods(response: AcpInitializeResponse) {
  return acpAuthMethods(response).map((method) => ({
    id: method.id,
    name: method.name,
    type: method.type,
    ...(method.legacy && { legacy: method.legacy }),
    ...(method.description != null && { description: method.description })
  }))
}

export function acpProtocolInfo(response: AcpInitializeResponse): LocalAgentProtocolInfo {
  return {
    protocolVersion: response.protocolVersion,
    agent: response.agentInfo
      ? {
          name: response.agentInfo.name,
          version: response.agentInfo.version,
          ...(response.agentInfo.title ? { title: response.agentInfo.title } : {})
        }
      : undefined,
    capabilities: response.agentCapabilities ?? {},
    authMethods: acpPublicAuthMethods(response),
    verified: ['handshake']
  }
}
