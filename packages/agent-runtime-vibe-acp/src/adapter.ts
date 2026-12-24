import { acpConfigRecord, tomlModelField } from '@cherrystudio/agent-runtime-acp/profile'
import { commonAcpToolFields, isPlainRecord } from '@cherrystudio/agent-runtime-acp/tools'
import type { AcpAccountReader, AcpHarnessAdapter } from '@cherrystudio/agent-runtime-acp/v1'

import { vibeCli } from './cli'

export const vibeModelProfile = tomlModelField(vibeCli.modelConfig.target, 'active_model')

export const readVibeAccount: AcpAccountReader = async (agent) => {
  const status = acpConfigRecord(await agent.request('_auth/status', {}))
  if (status?.configError) return { status: 'unknown' }
  if (status?.authState === 'signed_out') return { status: 'signed-out' }
  if (
    status?.authenticated === true &&
    (status.authState === 'os_keyring' || status.authState === 'vibe_home_env_file')
  )
    return { status: 'signed-in' }
  return { status: 'unknown' }
}

export const vibeAcpAdapter: AcpHarnessAdapter = {
  projectToolCall(tool, output) {
    const result = tool.rawOutput
    const filePath = tool.locations?.[0]?.path
    if (tool.status !== 'completed' || !filePath || !isPlainRecord(result)) return
    const common = { ...commonAcpToolFields(tool), filePath, output: output ?? result }
    if (tool._meta?.tool_name === 'write_file' && result.filePath === filePath && typeof result.content === 'string') {
      const content = result.content
      if (result.fileExisted === false) return { kind: 'write', ...common, content, created: true }
      if (typeof result.previousContent === 'string')
        return { kind: 'write', ...common, content, hunks: [{ oldString: result.previousContent, newString: content }] }
      if (result.fileExisted === true) return { kind: 'write', ...common, content, created: false }
    }
    if (tool._meta?.tool_name !== 'edit' || result.file !== filePath || !Array.isArray(result.occurrences)) return
    const edits = result.occurrences.flatMap((item: unknown) => {
      if (
        !isPlainRecord(item) ||
        typeof item.oldText !== 'string' ||
        typeof item.newText !== 'string' ||
        typeof item.newStartLine !== 'number' ||
        !Number.isSafeInteger(item.newStartLine) ||
        item.newStartLine < 1
      )
        return []
      return [
        {
          oldString: item.oldText,
          newString: item.newText,
          newStartLine: item.newStartLine,
          ...(typeof item.startLine === 'number' && { oldStartLine: item.startLine })
        }
      ]
    })
    if (!edits.length || edits.length !== result.occurrences.length) return
    return edits.length === 1 ? { kind: 'edit', ...common, ...edits[0] } : { kind: 'multi_edit', ...common, edits }
  },
  bind: () => ({
    // Vibe's ACP controller sets this exact hint on every user-invocable Skill.
    describeCommand: ({ name, input }) => {
      if (input?.hint === 'instructions for the skill') return { skill: true }
      if (name === 'compact' || name === 'retry') return { argsAsMessage: true }
      return undefined
    }
  })
}
