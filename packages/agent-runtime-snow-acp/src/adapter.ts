import {
  acpConfigRecord,
  type AcpJsonModelProfile,
  type AcpLaunch,
  type AcpModelSelection
} from '@cherrystudio/agent-runtime-acp/profile'
import { commonAcpToolFields, acpResultRecord, resolveAcpToolName } from '@cherrystudio/agent-runtime-acp/tools'
import type { AcpHarnessAdapter } from '@cherrystudio/agent-runtime-acp/v1'

import { snowCli } from './cli'

const snowProfile = {
  format: 'json',
  target: 'snow-config',
  readModel(doc) {
    const advanced = acpConfigRecord(doc.snowcfg)?.advancedModel
    const model = (typeof advanced === 'string' && advanced) || doc.model
    return typeof model === 'string' && model ? model : undefined
  },
  writeModel: (_doc, model) => [
    [['snowcfg', 'advancedModel'], model],
    [['snowcfg', 'basicModel'], model]
  ],
  launch(doc) {
    const model = acpConfigRecord(doc.snowcfg)?.advancedModel
    return doc.cherryManaged === true && typeof model === 'string' && model ? model : undefined
  }
} satisfies AcpJsonModelProfile<'snow-config'>

function snowSelection(configured: string | undefined, launch: Pick<AcpLaunch, 'nativeModel'>): AcpModelSelection {
  return { model: configured ?? launch.nativeModel, implicit: launch.nativeModel }
}

export const snowPreset = {
  id: snowCli.id,
  protocol: {
    toolFields: { output: 'result' },
    projectToolCall(tool, output) {
      if (tool.status !== 'completed') return
      const name = resolveAcpToolName(tool)
      const common = { ...commonAcpToolFields(tool), output: output ?? tool.rawOutput }
      if (name === 'filesystem-create' && typeof tool.rawOutput === 'string') {
        const path = /^File (?:created|overwritten) successfully: (.+)$/.exec(tool.rawOutput)?.[1]
        if (path) return { kind: 'write', ...common, filePath: path }
      }
      if (name !== 'filesystem-replaceedit') return
      const result = acpResultRecord(tool.rawOutput)
      if (
        typeof result?.filePath === 'string' &&
        typeof result.completeOldContent === 'string' &&
        typeof result.completeNewContent === 'string'
      )
        return {
          kind: 'edit',
          ...common,
          filePath: result.filePath,
          oldString: result.completeOldContent,
          newString: result.completeNewContent,
          oldStartLine: 1,
          newStartLine: 1
        }
    }
  } satisfies AcpHarnessAdapter,
  profile: snowProfile,
  selectModel: snowSelection
} as const
