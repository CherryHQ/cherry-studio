import type { AcpContentBlock, AcpPromptCapabilities } from '@cherrystudio/agent-runtime-acp/v1'

import { buildLocalPromptContent } from '../localContent'
import type { AgentRuntimeUserInput } from '../types'

export async function acpContent(
  input: AgentRuntimeUserInput,
  capabilities: AcpPromptCapabilities
): Promise<AcpContentBlock[]> {
  return buildLocalPromptContent(input, {
    images: capabilities.image === true,
    audio: capabilities.audio === true
  })
}
