import type { CallToolResult, McpServer } from '@modelcontextprotocol/server'
import * as z from 'zod'

import { application } from '@application'
import { redactionAuditService } from '@data/services/RedactionAuditService'
import { redactionEntryService } from '@data/services/RedactionEntryService'
import type { RedactionToolName } from '@main/ai/toolApproval/assistantToolNames'
import {
  RedactionFailureModeSchema,
  RedactionLayersConfigSchema,
  RedactionOverviewStatsSchema,
  RedactionRetentionDaysSchema,
  type RedactionPreferences
} from '@shared/data/types/redaction'

const preference = 'feature.redaction.settings'
const patchSchema = z.strictObject({
  enabled: z.boolean().optional(),
  layers: RedactionLayersConfigSchema.partial().strict().optional(),
  exemptLocalModels: z.boolean().optional(),
  failureMode: RedactionFailureModeSchema.optional(),
  retentionDays: RedactionRetentionDaysSchema.optional()
})

// Only aggregate numbers may leave Cherry. Source labels and even masked previews can identify a user.
const counters = RedactionOverviewStatsSchema.pick({
  days: true,
  redactedCount: true,
  distinctValueCount: true,
  checkedRequestCount: true,
  redactedRequestCount: true,
  degradedRequestCount: true,
  restoredCount: true,
  unrestoredCount: true,
  secretHits: true,
  ruleHits: true,
  localModelHits: true
})

function status(settings: RedactionPreferences) {
  const { customRules, whitelist } = redactionEntryService.getEntries()
  return {
    enabled: settings.enabled,
    layers: RedactionLayersConfigSchema.parse(settings.layers),
    localModelReady: application.get('RedactionInferenceService').isModelReady(),
    exemptLocalModels: settings.exemptLocalModels,
    failureMode: settings.failureMode,
    retentionDays: settings.retentionDays,
    customRuleCount: customRules.length,
    whitelistCount: whitelist.length,
    exemptProviderCount: settings.exemptProviderIds.length,
    exemptModelCount: settings.exemptModelIds.length
  }
}

function result(value: unknown): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(value) }] }
}

function failure(text: string): CallToolResult {
  return { isError: true, content: [{ type: 'text', text }] }
}

type Authorize = (tool: RedactionToolName, input: Record<string, unknown>, signal: AbortSignal) => Promise<() => void>

export function registerRedactionTools(server: McpServer, authorize?: Authorize) {
  // Desktop runtimes gate calls at dispatch. A local ACP lease must obtain the same approval here.
  async function run(
    tool: RedactionToolName,
    input: Record<string, unknown>,
    signal: AbortSignal,
    operation: (settings: RedactionPreferences) => CallToolResult | Promise<CallToolResult>
  ) {
    try {
      const recheck = authorize && (await authorize(tool, input, signal))
      signal.throwIfAborted()
      recheck?.()
    } catch {
      return failure('Redaction operation was cancelled or not authorized. Do not retry without user consent.')
    }
    try {
      return await operation(application.get('PreferenceService').get(preference))
    } catch {
      return failure('Redaction operation failed. Check Redaction settings in Cherry Studio.')
    }
  }

  server.registerTool(
    'redaction_status',
    {
      description:
        'Read Cherry Studio privacy redaction switches, model readiness, failure policy, retention and exception counts. No originals or rule text.',
      inputSchema: z.strictObject({}),
      annotations: { readOnlyHint: true }
    },
    (input, ctx) => run('redaction_status', input, ctx.mcpReq.signal, (settings) => result(status(settings)))
  )

  server.registerTool(
    'redaction_overview',
    {
      description:
        'Count requests, redactions, restorations and layer hits over 7 or 30 days (default 7), limited to the current retention period.',
      inputSchema: z.strictObject({ days: RedactionRetentionDaysSchema.optional() }),
      annotations: { readOnlyHint: true }
    },
    (input, ctx) =>
      run('redaction_overview', input, ctx.mcpReq.signal, (settings) => {
        const days = input.days === 30 ? settings.retentionDays : 7
        return result(counters.parse(redactionAuditService.getOverviewStats(days)))
      })
  )

  server.registerTool(
    'redaction_update',
    {
      description:
        'Change the specified global Cherry Studio redaction settings after explicit user approval. Disabling protection, exempting local models or choosing fail-open may send unredacted content. Check redaction_status before enabling the local model.',
      inputSchema: patchSchema
    },
    (input, ctx) => {
      if (!Object.keys(input).length || (input.layers && !Object.keys(input.layers).length))
        return failure('Specify at least one setting and omit empty layers.')
      return run('redaction_update', input, ctx.mcpReq.signal, async (settings) => {
        const next = { ...settings, ...input, layers: { ...settings.layers, ...input.layers } }
        const effective = status(next)
        if (input.layers?.localModel && !effective.localModelReady)
          return failure('Install the local redaction model in Cherry Studio before enabling this layer.')
        await application.get('PreferenceService').set(preference, next)
        return result(effective)
      })
    }
  )
}
