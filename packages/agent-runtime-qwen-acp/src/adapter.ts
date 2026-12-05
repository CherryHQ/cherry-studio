import { acpConfigRecord, type AcpJsonModelProfile } from '@cherrystudio/agent-runtime-acp/profile'
import type { AcpHarnessAdapter } from '@cherrystudio/agent-runtime-acp/v1'

import { qwenCli } from './cli'

function qwenModelId(model: string) {
  return model + '(openai)'
}

const qwenProfile = {
  format: 'json',
  target: qwenCli.modelConfig.target,
  writeModel: (_doc, model) => [[['model', 'name'], model]],
  readModel(doc) {
    const model = acpConfigRecord(doc.model)?.name
    return typeof model === 'string' && model ? model : undefined
  }
} satisfies AcpJsonModelProfile

export const qwenPreset = {
  id: qwenCli.id,
  profile: qwenProfile,
  catalogId: qwenModelId,
  protocol: {
    bind: () => ({
      describeCommand({ _meta }) {
        const source = _meta?.source
        const aliases = Array.isArray(_meta?.altNames)
          ? _meta.altNames.filter((alias): alias is string => typeof alias === 'string' && /^[^/\s]+$/.test(alias))
          : []
        return {
          ...(source === 'skill-dir-command' || source === 'bundled-skill' ? { skill: true } : {}),
          ...(aliases.length > 0 && { aliases })
        }
      }
    })
  } satisfies AcpHarnessAdapter
} as const
