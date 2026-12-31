import { createHookRunner } from '@cherrystudio/model-runtime/runtime'
import { loggerService } from '@logger'

export const logger = loggerService.withContext('agentLoop')

const runner = createHookRunner({ logger })

export const safeCall = runner.safeCall
export const wrapForwardedHook = runner.wrapForwardedHook
export const wrapToolsWithExecutionHooks = runner.wrapToolsWithExecutionHooks
