import { createHash } from 'node:crypto'

import { extractSystemPromptText } from './commands'

export interface PlannedFallbackSystemPrompt {
  readonly block: string
  readonly nextHash: string
}

/**
 * Compute the fallback `<agent_instructions>` user-turn prefix for runtimes without native
 * session-level system prompt channels (such as Cursor or ACP servers lacking `sessionCapabilities.systemPrompt`).
 */
export function planFallbackSystemPrompt({
  promptText,
  isResume,
  previousHash
}: {
  promptText: string | undefined
  isResume: boolean
  previousHash: string | undefined
}): PlannedFallbackSystemPrompt | undefined {
  const normalized = promptText?.trim() || undefined
  const nextHash = normalized ? createHash('sha256').update(normalized).digest('base64url') : ''

  if (!isResume) {
    if (!normalized) return undefined
    return {
      block: `<agent_instructions>\n${normalized}\n</agent_instructions>\n\n`,
      nextHash
    }
  }

  if (normalized && (previousHash ?? '') !== nextHash) {
    return {
      block: `<agent_instructions update="supersedes-prior">\nThe Agent's system instructions have been updated. Follow these updated instructions from this turn onward, superseding any earlier <agent_instructions> or response patterns from previous turns:\n\n${normalized}\n</agent_instructions>\n\n`,
      nextHash
    }
  }

  if (!normalized && previousHash) {
    return {
      block: `<agent_instructions update="supersedes-prior">\nThe Agent's prior <agent_instructions> have been cleared. Disregard earlier <agent_instructions> blocks and follow standard workspace and user instructions from this turn onward.\n</agent_instructions>\n\n`,
      nextHash: ''
    }
  }

  return undefined
}

/** Stateful tracker for pending fallback `<agent_instructions>` commits across turns. */
export class FallbackSystemPromptTracker {
  private pending?: PlannedFallbackSystemPrompt

  plan({
    systemPrompt,
    isResume,
    previousHash
  }: {
    systemPrompt: string | { mode: 'append' | 'override'; text: string } | undefined
    isResume: boolean
    previousHash: string | undefined
  }): PlannedFallbackSystemPrompt | undefined {
    this.pending = planFallbackSystemPrompt({
      promptText: extractSystemPromptText(systemPrompt),
      isResume,
      previousHash
    })
    return this.pending
  }

  peekBlock(): string | undefined {
    return this.pending?.block
  }

  consumeCommitHash(): string | undefined {
    if (!this.pending) return undefined
    const hash = this.pending.nextHash
    this.pending = undefined
    return hash
  }

  clear(): void {
    this.pending = undefined
  }
}
