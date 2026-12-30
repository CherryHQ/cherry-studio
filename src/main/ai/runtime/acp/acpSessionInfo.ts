import {
  acpAuthMethods,
  type AcpForkCapabilities,
  type AcpInitializeResponse
} from '@cherrystudio/agent-runtime-acp/v1'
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

export function acpProtocolInfo(
  response: AcpInitializeResponse,
  forkCapabilities?: AcpForkCapabilities
): LocalAgentProtocolInfo {
  const baseCapabilities: Record<string, unknown> = { ...response.agentCapabilities }
  if (forkCapabilities) {
    baseCapabilities.fork = {
      supported: forkCapabilities.supported,
      ...(forkCapabilities.additionalDirectories ? { additionalDirectories: true } : {}),
      ...(forkCapabilities.systemPrompt ? { systemPrompt: true } : {}),
      ...(forkCapabilities.meta ? { _meta: forkCapabilities.meta } : {})
    }
  }
  return {
    protocolVersion: response.protocolVersion,
    agent: response.agentInfo
      ? {
          name: response.agentInfo.name,
          version: response.agentInfo.version,
          ...(response.agentInfo.title ? { title: response.agentInfo.title } : {})
        }
      : undefined,
    capabilities: baseCapabilities,
    authMethods: acpPublicAuthMethods(response),
    verified: ['handshake']
  }
}
