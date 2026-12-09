export const VOLATILE_PROMPT_VARIABLES = ['{{time}}', '{{datetime}}'] as const

const SUPPORTED_VARIABLES = [
  '{{username}}',
  '{{date}}',
  ...VOLATILE_PROMPT_VARIABLES,
  '{{system}}',
  '{{language}}',
  '{{arch}}',
  '{{model_name}}'
] as const

type PromptVariableValue = string | null | undefined

/** Process-specific readers for the variables whose value lives outside the prompt itself. */
export interface PromptVariableSources {
  username: () => PromptVariableValue | Promise<PromptVariableValue>
  /** `mac`, `windows` or `linux`. */
  system: () => PromptVariableValue | Promise<PromptVariableValue>
  language: () => PromptVariableValue | Promise<PromptVariableValue>
  arch: () => PromptVariableValue | Promise<PromptVariableValue>
  onError?: (variable: string, error: unknown) => void
}

const SOURCED_VARIABLES = [
  ['{{username}}', 'username', 'Unknown Username'],
  ['{{system}}', 'system', 'Unknown System'],
  ['{{language}}', 'language', 'Unknown System Language'],
  ['{{arch}}', 'arch', 'Unknown Architecture']
] as const

export const containsSupportedVariables = (prompt: string): boolean =>
  SUPPORTED_VARIABLES.some((variable) => prompt.includes(variable))

const pad2 = (value: number): string => String(value).padStart(2, '0')

/**
 * Local date and time as `Tue 2026-12-08 14:05:09 +11:00`: year-first with a two-digit month and day, so a
 * model cannot read 08/12 as August 12th, whatever the user's locale. The weekday is always English.
 */
function formatUnambiguousDateTime(now: Date): string {
  const weekday = now.toLocaleDateString('en-US', { weekday: 'short' })
  const date = `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`
  const time = `${pad2(now.getHours())}:${pad2(now.getMinutes())}:${pad2(now.getSeconds())}`
  const offsetMinutes = -now.getTimezoneOffset()
  const sign = offsetMinutes < 0 ? '-' : '+'
  const absolute = Math.abs(offsetMinutes)
  return `${weekday} ${date} ${time} ${sign}${pad2(Math.floor(absolute / 60))}:${pad2(absolute % 60)}`
}

export async function replacePromptVariables(
  prompt: string,
  modelName: string | undefined,
  sources: PromptVariableSources
): Promise<string> {
  if (typeof prompt !== 'string') return prompt

  const values = new Map<string, string>()
  const now = new Date()

  if (prompt.includes('{{date}}')) {
    const date = now.toLocaleDateString(undefined, {
      weekday: 'short',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric'
    })
    values.set('{{date}}', date)
  }

  if (prompt.includes('{{time}}')) {
    values.set('{{time}}', now.toLocaleTimeString())
  }

  if (prompt.includes('{{datetime}}')) {
    values.set('{{datetime}}', formatUnambiguousDateTime(now))
  }

  for (const [variable, source, fallback] of SOURCED_VARIABLES) {
    if (!prompt.includes(variable)) continue
    let value: PromptVariableValue
    try {
      value = await sources[source]()
    } catch (error) {
      sources.onError?.(variable, error)
    }
    values.set(variable, value || fallback)
  }

  if (prompt.includes('{{model_name}}')) {
    values.set('{{model_name}}', modelName ?? 'Unknown Model')
  }

  // Match the template once so dollar signs and placeholders inside a value stay literal.
  return prompt.replace(/\{\{\w+\}\}/g, (variable) => values.get(variable) ?? variable)
}
