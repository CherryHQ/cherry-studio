import type { FinishReason, LanguageModelUsage, ModelMessage } from 'ai'

import { createExecutor } from '@cherrystudio/model-runtime/runtime'
import type { StringKeys } from '@cherrystudio/model-runtime/runtime'
import { runPortableSingleStepText, type SingleStepExecutorStreamResult } from '@cherrystudio/model-runtime/runtime'
import { logAiFailure } from '@main/ai/errorReporting'

import { fitModelMessagesToHardBodyLimit } from '../../messages/outboundMediaBudget'
import type { AppProviderSettingsMap } from '../../types'
import { classifyAiSdkFailure } from './failureFacts'
import { logger } from './loop/hookRunner'
import type { AgentLoopParams } from './loop/types'

type AppProviderKey = StringKeys<AppProviderSettingsMap>

export type SingleStepTextParams<T extends AppProviderKey = AppProviderKey> = Pick<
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
  | 'mediaBudget'
>

export async function runSingleStepText<T extends AppProviderKey>(
  params: SingleStepTextParams<T>,
  input: { prompt: string } | { messages: ModelMessage[] },
  signal?: AbortSignal,
  mode: 'generate' | 'stream' = 'generate',
  onTextDelta?: (delta: string) => void
): Promise<{ text: string; usage: LanguageModelUsage; finishReason: FinishReason; rawFinishReason?: string }> {
  return runPortableSingleStepText(
    params,
    input,
    {
      logger,
      ...(params.mediaBudget?.hardBodyLimit !== undefined
        ? {
            transformMessages: (messages) =>
              fitModelMessagesToHardBodyLimit(messages, params.mediaBudget!.hardBodyLimit!)
          }
        : {}),
      createExecutor: async () => {
        const executor = await createExecutor<AppProviderSettingsMap, T>(
          params.providerId,
          params.providerSettings,
          params.plugins
        )
        return {
          streamText: (opts, wrapModel) =>
            executor.streamText(opts as any, wrapModel) as Promise<SingleStepExecutorStreamResult>,
          generateText: async (opts, wrapModel) => await executor.generateText(opts as any, wrapModel)
        }
      },
      reportFailure: ({ message, error, operation, hookFailed }) => {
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
        logAiFailure(logger, message, error, operation, classifyAiSdkFailure(error))
      }
    },
    signal,
    mode,
    onTextDelta
  )
}
