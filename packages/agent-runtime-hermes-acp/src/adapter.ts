import type { AcpHarnessAdapter } from '@cherrystudio/agent-runtime-acp/v1'

import { hermesCli } from './cli'
import { projectHermesToolCall } from './tools'

function hermesModelId(model: string) {
  return 'custom:' + model
}

export const hermesAcpAdapter: AcpHarnessAdapter = {
  // Hermes reports a missing native session on session/load|resume as -32603 with detail "not_found".
  isMissingSessionError: ({ code, message }) => code === -32603 && /(?:^|\s)not_found(?:\s|$)/i.test(message),
  projectToolCall: projectHermesToolCall
}

export const hermesPreset = {
  id: hermesCli.id,
  catalogId: hermesModelId,
  profile: { format: 'yaml', target: 'hermes-config', path: ['model', 'default'] },
  protocol: hermesAcpAdapter
} as const
