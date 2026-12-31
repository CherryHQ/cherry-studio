import type { ModelMessage, TextStreamPart, ToolSet } from 'ai'

import { createExecutor } from '@cherrystudio/model-runtime/runtime'
import type { StringKeys } from '@cherrystudio/model-runtime/runtime'
import { runPortableSingleStepStream, type SingleStepExecutorStreamResult } from '@cherrystudio/model-runtime/runtime'
import { logAiFailure } from '@main/ai/errorReporting'

import type { AppProviderSettingsMap } from '../../types'
import { classifyAiSdkFailure } from './failureFacts'
import { logger } from './loop/hookRunner'
import type { AgentLoopParams } from './loop/types'

type AppProviderKey = StringKeys<AppProviderSettingsMap>

export type SingleStepStreamParams<T extends AppProviderKey = AppProviderKey> = Pick<
  AgentLoopParams<T>,
  | 'providerId'
  | 'providerSettings'
  | 'modelId'
  | 'plugins'
  | 'wrapModel'
  | 'tools'
  | 'system'
  | 'options'
  | 'hookParts'
  | 'mediaCapabilities'
  | 'toolResultMediaCapabilities'
> & {
  readonly errorContext?: { readonly providerId: string; readonly modelId: string }
}

export async function runSingleStepStream<T extends AppProviderKey>(
  params: SingleStepStreamParams<T>,
  input: { messages: ModelMessage[] },
  signal?: AbortSignal
): Promise<{ fullStream: AsyncIterable<TextStreamPart<ToolSet>> }> {
  return runPortableSingleStepStream(
    params,
    input,
    {
      logger,
      createExecutor: async () => {
        const executor = await createExecutor<AppProviderSettingsMap, T>(
          params.providerId,
          params.providerSettings,
          params.plugins
        )
        return {
          streamText: (opts, wrapModel) =>
            executor.streamText(opts as any, wrapModel) as Promise<SingleStepExecutorStreamResult>
        }
      },
      reportFailure: ({ message, error, rawError, operation, hookFailed }) => {
        if (hookFailed) {
          logAiFailure(logger, message, error, operation, {
            source: 'application',
            kind: 'defect',
            reason: 'hook_failed',
            outcome: 'failed',
            runtime: 'ai-sdk'
          })
          return
        }
        logAiFailure(logger, message, error, operation, classifyAiSdkFailure(rawError ?? error))
      }
    },
    signal
  )
}
