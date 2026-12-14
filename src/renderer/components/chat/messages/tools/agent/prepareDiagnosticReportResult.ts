import { getToolName, isToolUIPart } from 'ai'

import type { McpToolResponse, NormalToolResponse } from '@renderer/types/mcpTool'
import { isDeferredToolOutput } from '@shared/ai/transport'
import type { CherryMessagePart } from '@shared/data/types/message'
import {
  DIAGNOSTIC_DESCRIPTION_MAX_BYTES,
  diagnosticDescriptionByteLength,
  normalizeDiagnosticDescription
} from '@shared/utils/diagnostics'

import { buildToolResponseFromPart } from '../toolResponse'

const PREPARE_DIAGNOSTIC_REPORT_TOOL_NAME = 'mcp__assistant__prepare_diagnostic_report'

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

export function isPrepareDiagnosticReportToolResponse(toolResponse: McpToolResponse | NormalToolResponse): boolean {
  const { tool } = toolResponse
  if (tool.name === PREPARE_DIAGNOSTIC_REPORT_TOOL_NAME || tool.id === PREPARE_DIAGNOSTIC_REPORT_TOOL_NAME) return true
  return (
    tool.type === 'mcp' &&
    'serverId' in tool &&
    tool.serverId === 'assistant' &&
    tool.name === 'prepare_diagnostic_report'
  )
}

export function getPrepareDiagnosticReportResult(
  toolResponse: McpToolResponse | NormalToolResponse
): PrepareDiagnosticReportResult | undefined {
  if (toolResponse.status !== 'done' || !isPrepareDiagnosticReportToolResponse(toolResponse)) return undefined
  return parsePrepareDiagnosticReportResult(toolResponse.response)
}

export function isPrepareDiagnosticReportResultPart(part: CherryMessagePart): boolean {
  if (!isToolUIPart(part) || part.state !== 'output-available') return false
  const rawName = getToolName(part).trim()
  if (rawName !== 'prepare_diagnostic_report' && !rawName.endsWith('__prepare_diagnostic_report')) return false

  const toolResponse = buildToolResponseFromPart(part)
  if (!toolResponse || !isPrepareDiagnosticReportToolResponse(toolResponse)) return false
  return isDeferredToolOutput(toolResponse.response) || getPrepareDiagnosticReportResult(toolResponse) !== undefined
}
