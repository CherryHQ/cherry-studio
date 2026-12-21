/**
 * The result a scheduled-task run ends with: a `summary` for the user and a
 * `report` for the Agent that relays it in a conversation.
 *
 * Runtimes that support a structured final reply enforce
 * {@link TASK_RUN_RESULT_JSON_SCHEMA} at the end of the run's turn; the rest
 * rely on the run prompt (see `frameScheduledTrigger`). Either way the host
 * reads the final reply with {@link readTaskRunResult}.
 */

import type { JSONSchema7 } from '@ai-sdk/provider'
import * as z from 'zod'

/** JSON Schema of a task run's final reply. */
export const TASK_RUN_RESULT_JSON_SCHEMA: JSONSchema7 = {
  type: 'object',
  properties: {
    summary: {
      type: 'string',
      description: 'One sentence for the user about what this run did.'
    },
    report: {
      type: ['string', 'null'],
      description:
        'What the Agent in the user conversation should tell the user, written for that Agent; null when nothing is worth reporting.'
    }
  },
  required: ['summary', 'report'],
  additionalProperties: false
}

const TaskRunResultSchema = z.strictObject({ summary: z.string(), report: z.string().nullable() })

export type TaskRunResult = {
  /** Null when the run ended without a valid result. */
  summary: string | null
  /** Null when the run has nothing to report. */
  report: string | null
}

/**
 * What a runtime that checks the result itself sends once when a run's final
 * answer is not a valid result.
 */
export const TASK_RUN_RESULT_CORRECTION =
  'Your final reply was not the result this run must end with. Reply again with only the JSON object {"summary": ..., "report": ...} described above, and nothing else.'

/** The result in a final answer's last text, or undefined when it is not a valid result. */
export function parseTaskRunResult(text: string): TaskRunResult | undefined {
  const parsed = TaskRunResultSchema.safeParse(parseJson(unfence(text.trim())))
  if (!parsed.success) return undefined
  return { summary: parsed.data.summary.trim() || null, report: parsed.data.report?.trim() || null }
}

/**
 * Read a run's final reply from its text parts. The result is the last part:
 * runtimes put commentary or earlier answers before it. A reply without a valid
 * result keeps its trimmed text as the report, so a malformed result never
 * drops a report.
 */
export function readTaskRunResult(textParts: readonly string[]): TaskRunResult {
  return parseTaskRunResult(textParts.at(-1) ?? '') ?? { summary: null, report: textParts.join('').trim() || null }
}

/** Runtimes without a structured reply may wrap the object in one Markdown code fence. */
function unfence(text: string): string {
  const fenced = /^```(?:json)?\s*\n([\s\S]*?)\n?```$/.exec(text)
  return fenced ? fenced[1] : text
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}
