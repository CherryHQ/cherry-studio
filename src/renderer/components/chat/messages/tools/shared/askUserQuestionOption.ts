import type { AskUserQuestionOption } from './agentToolTypes'

const RECOMMENDED_WORD_PATTERN =
  '(?:recommended|推荐|推薦|推奨|おすすめ|추천|recommandé|empfohlen|recomendado|consigliato|рекомендуется)'
const BRACKETED_RECOMMENDED_PATTERN = `(?:[\\(（]\\s*${RECOMMENDED_WORD_PATTERN}\\s*[\\)）]|[\\[【［]\\s*${RECOMMENDED_WORD_PATTERN}\\s*[\\]】］])`
const LEADING_RECOMMENDED_RE = new RegExp(
  `^\\s*${BRACKETED_RECOMMENDED_PATTERN}(?:\\s*[:：]\\s*|\\s+[-–—]\\s+|\\s*)`,
  'i'
)
const TRAILING_RECOMMENDED_RE = new RegExp(`(?:\\s+[-–—]\\s+|\\s*)${BRACKETED_RECOMMENDED_PATTERN}\\s*$`, 'i')

export interface ParsedAskUserQuestionOptionLabel {
  label: string
  recommended: boolean
}

/**
 * Extracts harness-specific "(Recommended)" / "（推荐）" markers from an
 * AskUserQuestion option label for presentation without mutating wire labels.
 */
export function parseAskUserQuestionOptionLabel(
  rawLabel: string,
  explicitRecommended?: boolean
): ParsedAskUserQuestionOptionLabel {
  let current = rawLabel.trim()
  let stripped = false

  while (current.length > 0) {
    let next = current.replace(LEADING_RECOMMENDED_RE, '').trim()
    if (next === current) {
      next = current.replace(TRAILING_RECOMMENDED_RE, '').trim()
    }
    if (next === current) break
    if (!next) {
      return {
        label: rawLabel,
        recommended: explicitRecommended === true
      }
    }
    current = next
    stripped = true
  }

  return {
    label: stripped ? current : rawLabel,
    recommended: explicitRecommended === true || stripped
  }
}

/**
 * Matches a stored AskUserQuestion answer string back to its selected option(s),
 * preserving exact matches and multi-select ", "-joined lists even when labels contain commas.
 * Returns undefined for custom freeform answers so user-typed text is rendered untouched.
 */
export function matchAskUserQuestionAnswerOptions(
  answer: string,
  options: readonly AskUserQuestionOption[]
): AskUserQuestionOption[] | undefined {
  if (!answer || options.length === 0) return undefined

  const exact = options.find((option) => option.label === answer)
  if (exact) return [exact]

  // Match longer labels first so labels containing ", " resolve before shorter prefixes.
  const sorted = [...options]
    .filter((option) => option.label.length > 0)
    .sort((a, b) => b.label.length - a.label.length)
  if (sorted.length === 0) return undefined

  const matchFrom = (offset: number): AskUserQuestionOption[] | undefined => {
    if (offset === answer.length) return []
    for (const option of sorted) {
      if (!answer.startsWith(option.label, offset)) continue
      const next = offset + option.label.length
      if (next === answer.length) return [option]
      if (answer.startsWith(', ', next)) {
        const rest = matchFrom(next + 2)
        if (rest) return [option, ...rest]
      }
    }
    return undefined
  }

  return matchFrom(0)
}
