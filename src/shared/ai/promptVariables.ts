import dayjs from 'dayjs'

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

function formatPromptDateTime(now: Date): string {
  // Day.js rounds historical system offsets to 15-minute increments.
  const offset = -now.getTimezoneOffset()
  // ISO offsets have minute precision. Some runtimes truncate the offset but keep local seconds.
  if (!Number.isInteger(offset) || now.getSeconds() !== now.getUTCSeconds()) {
    return now.toISOString()
  }

  const minutes = Math.abs(offset)
  const hoursPart = String(Math.floor(minutes / 60)).padStart(2, '0')
  const minutesPart = String(minutes % 60).padStart(2, '0')
  const zone = `${offset < 0 ? '-' : '+'}${hoursPart}:${minutesPart}`
  return `${dayjs(now).format('YYYY-MM-DDTHH:mm:ss')}${zone}`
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
    values.set('{{datetime}}', formatPromptDateTime(now))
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
