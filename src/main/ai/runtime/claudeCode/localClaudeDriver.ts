import { application } from '@application'
import type { RuntimeAccountAccess } from '@cherrystudio/agent-runtime'
import { claudeCommandCatalog } from '@cherrystudio/agent-runtime-claude-code/commands'
import { withStartupSignal } from '@cherrystudio/agent-runtime/stdio'
import type { LocalAgentConfiguration, LocalAgentRuntime } from '@shared/ai/localAgent'

import { AgentSessionForkError, type RuntimeForkInput, type RuntimeForkResult } from '../fork'
import { LocalClaudeForkCheckpointSchema } from '../localFork'
import type { LocalRuntimeConnectInput } from '../types'
import { forkClaudeSession } from './claudeFork'
import { parseClaudeForkCheckpoint } from './forkCheckpoint'
import { loadLocalClaudeRuntime } from './loaders'

export const commands = () => claudeCommandCatalog

export async function connect(input: LocalRuntimeConnectInput, config: LocalAgentRuntime, cwd: string) {
  const { LocalClaudeConnection } = await loadLocalClaudeRuntime()
  const live = new LocalClaudeConnection(input, config)
  return withStartupSignal(
    AbortSignal.timeout(30_000),
    () => live.start(cwd),
    async () => {
      live.cancelStartup()
      await live.close()
    }
  )
}

export async function listModels(config: LocalAgentConfiguration) {
  const cwd = application.getPath('cherry.bin')
  const { probeLocalClaude } = await loadLocalClaudeRuntime()
  return probeLocalClaude(config, cwd, AbortSignal.timeout(30_000))
}

export async function check(config: LocalAgentConfiguration): Promise<void> {
  await listModels(config)
}

export async function fork(input: RuntimeForkInput): Promise<RuntimeForkResult> {
  const checkpoint = LocalClaudeForkCheckpointSchema.safeParse(input.checkpoint)
  if (!checkpoint.success) throw new AgentSessionForkError('unsupported_checkpoint')
  const checkpoints = input.checkpoints.map((item) => {
    const parsed = LocalClaudeForkCheckpointSchema.safeParse(item)
    if (!parsed.success) throw new AgentSessionForkError('unsupported_checkpoint')
    return {
      runtime: 'claude-code' as const,
      runtimeSessionId: parsed.data.runtimeSessionId,
      messageUuid: parsed.data.messageUuid,
      configDir: parsed.data.configDir
    }
  })
  const result = await forkClaudeSession({
    ...input,
    checkpoint: {
      runtime: 'claude-code',
      runtimeSessionId: checkpoint.data.runtimeSessionId,
      messageUuid: checkpoint.data.messageUuid,
      configDir: checkpoint.data.configDir
    },
    checkpoints
  })
  return {
    ...result,
    checkpoints: result.checkpoints.map((item) => {
      const remapped = parseClaudeForkCheckpoint(item)
      return LocalClaudeForkCheckpointSchema.parse({
        runtime: 'local',
        protocol: 'claude',
        runtimeSessionId: remapped.runtimeSessionId,
        messageUuid: remapped.messageUuid,
        configDir: remapped.configDir
      })
    })
  }
}

export function bindAccount(config: LocalAgentConfiguration): RuntimeAccountAccess {
  return {
    async readSubscriptionUsage(signal) {
      if (config.sourceModelViaGateway) return { status: 'unsupported' }
      const { probeLocalClaudeSubscription } = await loadLocalClaudeRuntime()
      return probeLocalClaudeSubscription(config, application.getPath('cherry.bin'), signal)
    }
  }
}
