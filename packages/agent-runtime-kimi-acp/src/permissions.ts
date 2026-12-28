import type { AcpHarnessAdapter } from '@cherrystudio/agent-runtime-acp/v1'

const KIMI_QUESTION_OPT_PATTERN = /^q\d+_opt_\d+$/
const KIMI_QUESTION_SKIP_PATTERN = /^q\d+_skip$/

export const kimiPermissions = {
  permissionQuestion({ toolCall, options }) {
    if (options.length === 0) return undefined
    const isKimiQuestion =
      options.every(
        ({ optionId }) => KIMI_QUESTION_OPT_PATTERN.test(optionId) || KIMI_QUESTION_SKIP_PATTERN.test(optionId)
      ) && options.some(({ optionId }) => KIMI_QUESTION_OPT_PATTERN.test(optionId))
    if (!isKimiQuestion) return undefined

    const choices: { id: string; label: string }[] = []
    for (const { name, optionId } of options) {
      if (KIMI_QUESTION_SKIP_PATTERN.test(optionId)) continue
      const label = name.trim() || optionId
      choices.push({ id: optionId, label })
    }
    if (choices.length === 0) return undefined

    const raw = toolCall.rawInput
    const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : undefined
    const text =
      (typeof input?.question === 'string' && input.question.trim()) ||
      (typeof input?.prompt === 'string' && input.prompt.trim()) ||
      toolCall.title?.trim() ||
      'Question'
    return {
      text,
      allowCustomAnswer: false,
      options: choices,
      optionIdFor(answer: string) {
        const exact = choices.find(({ id }) => id === answer)
        if (exact) return exact.id
        const matches = choices.filter(({ label }) => label === answer)
        return matches.length === 1 ? matches[0].id : undefined
      }
    }
  }
} satisfies Required<Pick<AcpHarnessAdapter, 'permissionQuestion'>>
