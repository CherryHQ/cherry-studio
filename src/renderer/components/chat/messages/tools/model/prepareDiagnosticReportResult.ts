import { getToolName, isToolUIPart } from 'ai'

import { CHERRY_MCP_SERVER, LEGACY_CHERRY_MCP_SERVER, matchesCherryServer } from '@shared/ai/tools/cherryToolIdentity'
import { isDeferredToolOutput } from '@shared/ai/transport'
import type { CherryMessagePart } from '@shared/data/types/message'
import {
  DIAGNOSTIC_DESCRIPTION_MAX_BYTES,
  diagnosticDescriptionByteLength,
  normalizeDiagnosticDescription
} from '@shared/utils/diagnostics'

import { projectToolCall } from './projectToolCall'
import { getToolCallRawOutput, type ToolCallView } from './toolCallView'

const PREPARE_DIAGNOSTIC_REPORT_TOOL_NAMES = new Set([
  'mcp__app__prepare_diagnostic_report',
  'mcp__assistant__prepare_diagnostic_report'
])

export interface PrepareDiagnosticReportResult {
  readonly ok: true
  readonly description: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseJson(value: string): unknown {
  try {
    return JSON.parse(value)
  } catch {
    return undefined
  }
}

export function parsePrepareDiagnosticReportResult(value: unknown): PrepareDiagnosticReportResult | undefined {
  if (isRecord(value) && value.isError === true) return undefined

  let candidate: unknown = value
  if (isRecord(value)) {
    candidate = value.structuredContent ?? value
    if (candidate === value && Array.isArray(value.content)) candidate = value.content
  }

  if (Array.isArray(candidate)) {
    candidate = parseJson(
      candidate
        .map((item) => (isRecord(item) && typeof item.text === 'string' ? item.text : ''))
        .filter(Boolean)
        .join('\n')
    )
  } else if (typeof candidate === 'string') {
    candidate = parseJson(candidate)
  }

  if (
    !isRecord(candidate) ||
    candidate.ok !== true ||
    typeof candidate.description !== 'string' ||
    candidate.description.trim().length === 0
  ) {
    return undefined
  }

  const description = normalizeDiagnosticDescription(candidate.description.trim())
  if (diagnosticDescriptionByteLength(description) > DIAGNOSTIC_DESCRIPTION_MAX_BYTES) return undefined

  return { ok: true, description }
}

export function isPrepareDiagnosticReportToolResponse(view: ToolCallView): boolean {
  const { wireName, displayName, mcp } = view.identity
  if (PREPARE_DIAGNOSTIC_REPORT_TOOL_NAMES.has(wireName) || PREPARE_DIAGNOSTIC_REPORT_TOOL_NAMES.has(displayName)) {
    return true
  }
  return (
    matchesCherryServer(mcp?.serverId, CHERRY_MCP_SERVER.APP, [LEGACY_CHERRY_MCP_SERVER.ASSISTANT]) &&
    mcp?.toolName === 'prepare_diagnostic_report'
  )
}

export function getPrepareDiagnosticReportResult(view: ToolCallView): PrepareDiagnosticReportResult | undefined {
  if (view.execution.phase !== 'done' || !isPrepareDiagnosticReportToolResponse(view)) return undefined
  return parsePrepareDiagnosticReportResult(getToolCallRawOutput(view))
}

export function isPrepareDiagnosticReportResultPart(part: CherryMessagePart): boolean {
  if (!isToolUIPart(part) || part.state !== 'output-available') return false
  const rawName = getToolName(part).trim()
  if (rawName !== 'prepare_diagnostic_report' && !rawName.endsWith('__prepare_diagnostic_report')) return false

  const view = projectToolCall(part)
  if (!view || !isPrepareDiagnosticReportToolResponse(view)) return false
  return isDeferredToolOutput(getToolCallRawOutput(view)) || getPrepareDiagnosticReportResult(view) !== undefined
}
