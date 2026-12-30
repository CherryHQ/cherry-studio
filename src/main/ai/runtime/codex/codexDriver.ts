import { application } from '@application'
import type { RuntimeAccountAccess } from '@cherrystudio/agent-runtime'
import { CodexRequestError } from '@cherrystudio/agent-runtime-codex/app-server-client'
import {
  forkCodexThread,
  readCodexAccount,
  readCodexSubscriptionUsage
} from '@cherrystudio/agent-runtime-codex/launcher'
import { withStartupSignal } from '@cherrystudio/agent-runtime/stdio'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import type { LocalAgentConfiguration, LocalAgentRuntime } from '@shared/ai/localAgent'

import { AgentSessionForkError, type RuntimeForkInput, type RuntimeForkResult } from '../fork'
import { LocalCodexForkCheckpointSchema } from '../localFork'
import type { LocalRuntimeConnectInput } from '../types'
import { resolveCodexLaunch } from './codexLaunch'
import { checkCodex, listCodexModels } from './codexManagement'
import { codexProcessHost } from './processHost'

export const commands = async () => (await import('@cherrystudio/agent-runtime-codex')).codexCommandCatalog

export async function connect(input: LocalRuntimeConnectInput, config: LocalAgentRuntime, cwd: string) {
  const { CodexSessionHost } = await import('./CodexSessionHost')
  const host = new CodexSessionHost(input.sessionId, input.agentId, config, input.localTarget, input.headless)
  const restore = input.resumeToken
    ? {
        threadId: input.resumeToken,
        kind:
          !input.nativeSessionId && !agentSessionMessageService.hasSessionMessages(input.sessionId)
            ? ('empty-prewarm' as const)
            : ('required' as const)
      }
    : undefined
  return withStartupSignal(
    AbortSignal.timeout(30_000),
    () => host.start(cwd, restore, input.branchHead),
    () => host.close()
  )
}

const MISSING_CODEX_ROLLOUT = /no rollout found|rollout.*not found|thread.*not found|not found/i

export async function fork(input: RuntimeForkInput, config: LocalAgentConfiguration): Promise<RuntimeForkResult> {
  const checkpoint = LocalCodexForkCheckpointSchema.safeParse(input.checkpoint)
  if (!checkpoint.success) throw new AgentSessionForkError('unsupported_checkpoint')
  const checkpoints = input.checkpoints.map((item) => {
    const parsed = LocalCodexForkCheckpointSchema.safeParse(item)
    if (!parsed.success) throw new AgentSessionForkError('unsupported_checkpoint')
    if (parsed.data.threadId !== checkpoint.data.threadId) throw new AgentSessionForkError('history_changed')
    return parsed.data
  })
  const signal = AbortSignal.any([input.signal, AbortSignal.timeout(30_000)])
  try {
    const launch = await resolveCodexLaunch(config, input.targetCwd, signal, 'models')
    const { threadId } = await forkCodexThread(
      launch,
      codexProcessHost,
      {
        threadId: checkpoint.data.threadId,
        lastTurnId: checkpoint.data.turnId,
        cwd: input.targetCwd
      },
      signal
    )
    if (!threadId.trim() || threadId === checkpoint.data.threadId) {
      throw new AgentSessionForkError('history_corrupt')
    }
    return {
      resumeToken: threadId,
      checkpoints: checkpoints.map((item) =>
        LocalCodexForkCheckpointSchema.parse({
          ...item,
          threadId
        })
      ),
      publish: []
    }
  } catch (error) {
    if (input.signal.aborted) throw new AgentSessionForkError('cancelled')
    if (error instanceof AgentSessionForkError) throw error
    if (error instanceof CodexRequestError) {
      if (error.code === -32601) throw new AgentSessionForkError('runtime_unsupported', error.message)
      if (error.code === -32602) throw new AgentSessionForkError('unsupported_checkpoint', error.message)
      if (MISSING_CODEX_ROLLOUT.test(error.message)) throw new AgentSessionForkError('history_missing', error.message)
      throw new AgentSessionForkError('unsupported_checkpoint', error.message)
    }
    throw new AgentSessionForkError('history_missing', error instanceof Error ? error.message : String(error))
  }
}

export function listModels(config: LocalAgentConfiguration) {
  return listCodexModels({ ...config, nativeModel: undefined }, application.getPath('cherry.bin'))
}

export function check(config: LocalAgentConfiguration) {
  return checkCodex(config, application.getPath('cherry.bin'))
}

export function bindAccount(config: LocalAgentConfiguration): RuntimeAccountAccess {
  const launch = (signal: AbortSignal) =>
    resolveCodexLaunch(config, application.getPath('cherry.bin'), signal, 'models')
  return {
    async readAccount(signal) {
      return readCodexAccount(await launch(signal), codexProcessHost, signal)
    },
    async readSubscriptionUsage(signal) {
      if (config.sourceModelViaGateway) return { status: 'unsupported' }
      return readCodexSubscriptionUsage(await launch(signal), codexProcessHost, signal)
    }
  }
}
