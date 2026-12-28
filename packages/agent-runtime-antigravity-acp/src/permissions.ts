import type { AcpHarnessAdapter, AcpPermissionOption } from '@cherrystudio/agent-runtime-acp/v1'

const SECURITY_WARNING_META_KEY = 'agy.security.warning'
const OPTION_TEXT_LIMIT = 512
const QUESTION_TEXT_LIMIT = 8_000

function boundText(text: string, limit: number): string {
  if (text.length <= limit) return text
  let end = limit - 3
  const high = text.charCodeAt(end - 1)
  const low = text.charCodeAt(end)
  // Keep an astral character whole instead of emitting half a surrogate pair.
  if (high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff) end -= 1
  return `${text.slice(0, end)}...`
}

function securityWarning(option: AcpPermissionOption): string | undefined {
  const warning = option._meta?.[SECURITY_WARNING_META_KEY]
  if (!warning || typeof warning !== 'object' || Array.isArray(warning)) return undefined
  const { message, title } = warning as Record<string, unknown>
  const text = (typeof message === 'string' && message.trim()) || (typeof title === 'string' && title.trim())
  if (!text) return undefined
  return boundText(text, OPTION_TEXT_LIMIT)
}

export const antigravityPermissions = {
  permissionQuestion({ toolCall, options }) {
    if (!toolCall.toolCallId.startsWith('interaction_') || options.length === 0) return undefined
    const seenIds = new Set<string>()
    const choices: { label: string; optionId: string }[] = []
    for (const { name, optionId } of options) {
      if (!optionId.trim() || seenIds.has(optionId)) return undefined
      seenIds.add(optionId)
      choices.push({ label: boundText(name.trim() || optionId, OPTION_TEXT_LIMIT), optionId })
    }
    const raw = toolCall.rawInput
    const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : undefined
    const rawText =
      (typeof input?.prompt === 'string' && input.prompt.trim()) ||
      (typeof input?.question === 'string' && input.question.trim()) ||
      toolCall.title?.trim() ||
      'Question'
    const text = boundText(rawText, QUESTION_TEXT_LIMIT)
    return {
      text,
      allowCustomAnswer: false,
      options: choices.map(({ optionId, label }) => ({ id: optionId, label })),
      optionIdFor(answer: string) {
        const exact = choices.find(({ optionId }) => optionId === answer)
        if (exact) return exact.optionId
        const matches = choices.filter(({ label }) => label === answer)
        return matches.length === 1 ? matches[0].optionId : undefined
      }
    }
  },
  describePermissionOption(option) {
    return { scope: option.kind === 'allow_always' ? 'session' : undefined, warning: securityWarning(option) }
  }
} satisfies Required<Pick<AcpHarnessAdapter, 'permissionQuestion' | 'describePermissionOption'>>
