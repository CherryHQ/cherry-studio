import * as z from 'zod'

import { jsonModelField } from '@cherrystudio/agent-runtime-acp/profile'
import type { AcpHarnessAdapter, AcpTurnUsage } from '@cherrystudio/agent-runtime-acp/v1'
import { runUsageCommand, type LaunchSpec, type SpawnStdio } from '@cherrystudio/agent-runtime/stdio'

import { projectCopilotToolCall } from './tools'

export { readCopilotAccount, readCopilotSubscriptionUsage } from './accountUsage'

const copilotMessageCommands = new Set(['blame', 'init', 'research', 'review', 'rubber-duck', 'security-review'])

function subtractCopilotUsage(current: AcpTurnUsage, previous: AcpTurnUsage): AcpTurnUsage | undefined {
  const inputTokens = current.inputTokens - previous.inputTokens
  const outputTokens = current.outputTokens - previous.outputTokens
  const totalTokens = current.totalTokens - previous.totalTokens
  const cachedReadTokens =
    current.cachedReadTokens != null ? current.cachedReadTokens - (previous.cachedReadTokens ?? 0) : undefined
  const cachedWriteTokens =
    current.cachedWriteTokens != null ? current.cachedWriteTokens - (previous.cachedWriteTokens ?? 0) : undefined
  const thoughtTokens =
    current.thoughtTokens != null ? current.thoughtTokens - (previous.thoughtTokens ?? 0) : undefined
  if (
    inputTokens < 0 ||
    outputTokens < 0 ||
    totalTokens < 0 ||
    (cachedReadTokens !== undefined && cachedReadTokens < 0) ||
    (cachedWriteTokens !== undefined && cachedWriteTokens < 0) ||
    (thoughtTokens !== undefined && thoughtTokens < 0)
  ) {
    return current
  }
  if (inputTokens === 0 && outputTokens === 0 && totalTokens === 0) return undefined
  return {
    inputTokens,
    outputTokens,
    totalTokens,
    ...(cachedReadTokens !== undefined && { cachedReadTokens }),
    ...(cachedWriteTokens !== undefined && { cachedWriteTokens }),
    ...(thoughtTokens !== undefined && { thoughtTokens })
  }
}

export const copilotAcpAdapter: AcpHarnessAdapter = {
  projectToolCall: projectCopilotToolCall,
  registerProtocol() {
    // Copilot's PromptResponse.usage accumulates across turns in a session; diff against the prior total.
    const previousBySession = new Map<string, AcpTurnUsage>()
    return (sessionId) => ({
      read: () => undefined,
      normalizeUsage(usage) {
        const previous = previousBySession.get(sessionId)
        previousBySession.set(sessionId, usage)
        return previous ? subtractCopilotUsage(usage, previous) : usage
      },
      release() {}
    })
  },
  bind: () => ({
    describeCommand: ({ name }) => {
      if (name === 'compact' || name === 'fleet') return { argsAsMessage: true }
      return copilotMessageCommands.has(name) ? { submitAsMessage: true } : undefined
    }
  })
}

export const copilotModelProfile = jsonModelField('copilot-settings', 'model')

const skills = z.array(z.object({ name: z.string(), description: z.string(), enabled: z.boolean() }))

export async function readCopilotSkills(launch: LaunchSpec, spawn: SpawnStdio, signal: AbortSignal) {
  const result = await runUsageCommand(
    { ...launch, args: ['--no-auto-update', 'skill', 'list', '--json'] },
    spawn,
    AbortSignal.any([signal, AbortSignal.timeout(8000)])
  )
  if (!result.ok) return []
  return skills.parse(JSON.parse(result.stdout)).filter(({ enabled }) => enabled)
}
