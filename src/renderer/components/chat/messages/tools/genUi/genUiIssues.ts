import type { TFunction } from 'i18next'

import { collectGenUiIssues, GEN_UI_TOOL_NAME, genUiInputSchema, type GenUiIssue } from '@cherrystudio/gen-ui-protocol'
import { GEN_UI_ISSUES_HEADER } from '@shared/ai/genUi'
import { isPlainRecord } from '@shared/utils/type'

import { getToolCallErrorText, type ToolCallView } from '../model/toolCallView'
import { isGenUiToolResponse } from './genUiToolParts'

// Pi Durable strips `intent` before execution but preserves it in the stored transcript.
function stripToolIntent(input: unknown): unknown {
  if (!isPlainRecord(input) || !('intent' in input)) return input
  const rest = { ...input }
  delete rest.intent
  return rest
}

export function resolveGenUiStructuralIssues(view: ToolCallView): GenUiIssue[] | null {
  if (!isGenUiToolResponse(view) || view.execution.phase !== 'error') return null
  // Deferred Agent errors keep only the start of the feedback.
  const errorText = getToolCallErrorText(view)
  if (!errorText || !errorText.trimStart().startsWith(`${GEN_UI_ISSUES_HEADER}\n`)) return null
  const parsed = genUiInputSchema.safeParse(stripToolIntent(view.input))
  if (!parsed.success) return null
  const localImages = view.identity.mcp !== undefined || view.identity.wireName !== GEN_UI_TOOL_NAME
  const issues = collectGenUiIssues(parsed.data, { localImages, actionRefs: false })
  return issues.length ? issues : null
}

const quoted = (values: readonly string[]) => values.map((value) => `"${value}"`).join(', ')

function formatIssue(issue: GenUiIssue, t: TFunction): string {
  switch (issue.code) {
    case 'invalid_composition':
      return t('chat.genUi.error.invalidComposition', { id: issue.id })
    case 'duplicate_element_id':
      return t('chat.genUi.error.duplicateElementId', issue)
    case 'missing_child':
      return t('chat.genUi.error.missingChild', issue)
    case 'duplicate_child':
      return t('chat.genUi.error.duplicateChild', issue)
    case 'tabs_invalid_child':
      return t('chat.genUi.error.tabsInvalidChild', issue)
    case 'duplicate_field_name':
      return t('chat.genUi.error.duplicateFieldName', issue)
    case 'tab_outside_tabs':
      return t('chat.genUi.error.tabOutsideTabs', issue)
    case 'button_missing_field':
      return t('chat.genUi.error.buttonMissingField', { id: issue.id, field: `{${issue.fieldName}}` })
    case 'image_invalid_source':
      return t('chat.genUi.error.imageInvalidSource', issue)
    case 'field_default_outside_options': {
      const values = { name: issue.name, defaults: quoted(issue.invalidDefaults), options: quoted(issue.options) }
      return issue.invalidDefaults.length === 1
        ? t('chat.genUi.error.fieldDefaultOutsideOptionsSingle', values)
        : t('chat.genUi.error.fieldDefaultOutsideOptionsMultiple', values)
    }
    case 'pie_multiple_series':
      return t('chat.genUi.error.pieMultipleSeries', issue)
    case 'chart_series_length_mismatch':
      return t('chat.genUi.error.chartSeriesLengthMismatch', issue)
    case 'pie_negative_value':
      return issue.category === undefined
        ? t('chat.genUi.error.pieNegativeValue', issue)
        : t('chat.genUi.error.pieNegativeValueWithCategory', issue)
    case 'element_cycle':
      return t('chat.genUi.error.elementCycle', issue)
    case 'image_file_path_unsupported':
      return t('chat.genUi.error.imageFilePathUnsupported', issue)
  }
}

export function formatLocalizedGenUiIssues(issues: readonly GenUiIssue[], t: TFunction): string {
  return [
    t('chat.genUi.error.header', { toolName: GEN_UI_TOOL_NAME }),
    ...issues.map((issue) => `- ${formatIssue(issue, t)}`)
  ].join('\n')
}
