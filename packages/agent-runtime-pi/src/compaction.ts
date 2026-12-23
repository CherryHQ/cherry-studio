import type { Api, Message, Model, Usage } from '@earendil-works/pi-ai'
import { transformMessages } from '@earendil-works/pi-ai/api/transform-messages'
import {
  type AgentSession,
  type CompactionSettings,
  convertToLlm,
  type ExtensionFactory,
  type FileOperations
} from '@earendil-works/pi-coding-agent'

import type { CompactionReason } from './sessionEvents'

export interface CompactionSummaryRequest {
  reason: CompactionReason
  sessionId: string
  model: Model<Api>
  /** Native messages after Pi replay rules, before provider conversion. */
  messages: Message[]
  /** Summary of the previous compaction, to carry forward. */
  previousSummary?: string
  /** Focus given to a manual compaction (`session.compact(instructions)`). */
  instructions?: string
  signal: AbortSignal
  /**
   * The session's metered stream, read lazily at summarize time: every summary attempt goes through
   * admission, the run's request cap and summary-usage accounting. Never bypass it with a direct
   * model-runtime call.
   */
  stream: AgentSession['agent']['streamFunction']
}

/**
 * Host summarizer: its own prompt and model. The text it returns is stored as the compaction summary;
 * Pi frames it when it builds the next context. A rejection cancels the compaction.
 */
export type CompactionSummarizer = (
  request: CompactionSummaryRequest
) => Promise<string | { summary: string; usage: Usage }>

/** Pi's native compaction: on crossing `contextWindow - reserveTokens`, and one compact-and-retry on overflow. */
export interface AgentRuntimeCompaction
  extends
    Pick<CompactionSettings, 'enabled'>,
    Required<Pick<CompactionSettings, 'reserveTokens' | 'keepRecentTokens'>> {
  /** Without it, Pi's default summarizer runs on the session model through its native model runtime. */
  summarize?: CompactionSummarizer
}

/**
 * True when compaction budgets fit a session model's window. Budgets derived for another (larger)
 * model can exceed it: the compaction threshold (contextWindow - reserveTokens) goes negative and
 * the retained tail can outsize the window. Sessions fall back to their per-model native budgets.
 */
export function compactionBudgetsFitModel(
  compaction: Pick<AgentRuntimeCompaction, 'reserveTokens' | 'keepRecentTokens'>,
  model: { contextWindow: number }
): boolean {
  return compaction.reserveTokens + compaction.keepRecentTokens < model.contextWindow
}

/**
 * Picks a session's effective compaction config. A child binding may carry its own config — its
 * summarizer's model is registered in its own runtime — and then wins over the inherited (root)
 * config. Budgets derived for a different (larger) model must not shrink this session model's
 * threshold below zero, so an ill-fitting config falls back to the per-model native budgets while
 * keeping the summarizer.
 */
export function resolveSessionCompaction<S extends { reserveTokens: number; keepRecentTokens: number }>(options: {
  inherited?: AgentRuntimeCompaction
  nativeBudgets: S
  model: { contextWindow: number }
  /** A caller-pinned reserve (e.g. a compaction-percent trigger) wins over both budgets and config. */
  reserveTokens?: number
}): S | (S & AgentRuntimeCompaction) {
  const { inherited, nativeBudgets, model, reserveTokens } = options
  // Cap a pinned reserve against the FINAL retained-tail budget, not a fixed half window: the
  // threshold (window - reserve) must still leave room for the kept tail, but a feasible pinned
  // trigger (e.g. 30% of a 100k window with a 20k tail) must keep taking effect. A window too
  // small for any tail falls back to half the window.
  const finalKeepRecent =
    inherited && compactionBudgetsFitModel(inherited, model)
      ? inherited.keepRecentTokens
      : nativeBudgets.keepRecentTokens
  const room = model.contextWindow - finalKeepRecent - 1
  const reserveCeiling = room > 0 ? room : Math.floor(model.contextWindow / 2)
  const capped = reserveTokens === undefined ? undefined : Math.min(reserveCeiling, reserveTokens)
  const pinned = capped === undefined ? {} : { reserveTokens: capped }
  if (!inherited) return capped === undefined ? nativeBudgets : { ...nativeBudgets, reserveTokens: capped }
  return {
    ...nativeBudgets,
    ...inherited,
    ...(!compactionBudgetsFitModel(inherited, model)
      ? (() => {
          const keepRecentTokens = Math.min(nativeBudgets.keepRecentTokens, Math.floor(model.contextWindow / 3))
          return {
            reserveTokens: Math.min(
              nativeBudgets.reserveTokens,
              Math.max(0, model.contextWindow - keepRecentTokens - 1)
            ),
            keepRecentTokens
          }
        })()
      : {}),
    ...pinned
  }
}

/** The request the extension builds from Pi's compaction event; the session wrapper adds the metered stream. */
export type CompactionSummaryEventRequest = Omit<CompactionSummaryRequest, 'stream'>

const FILE_SECTION = /<(read-files|modified-files)>\n([\s\S]*?)\n<\/\1>/g

/**
 * Pi skips the file lists of hook-generated checkpoints, so the host keeps them in the summary text
 * and carries them forward from the previous summary.
 */
function withFileSections(summary: string, fileOps: FileOperations, previousSummary: string | undefined): string {
  const carried = [...(previousSummary ?? '').matchAll(FILE_SECTION)]
  const carriedPaths = (tag: string) =>
    carried.filter((match) => match[1] === tag).flatMap((match) => match[2].split('\n').filter(Boolean))
  const modified = new Set([...carriedPaths('modified-files'), ...fileOps.edited, ...fileOps.written])
  const read = new Set([...carriedPaths('read-files'), ...fileOps.read].filter((path) => !modified.has(path)))
  const sections = [
    read.size ? `<read-files>\n${[...read].sort().join('\n')}\n</read-files>` : '',
    modified.size ? `<modified-files>\n${[...modified].sort().join('\n')}\n</modified-files>` : ''
  ].filter(Boolean)
  const body = summary.replace(FILE_SECTION, '').trim()
  return sections.length ? `${body}\n\n${sections.join('\n\n')}` : body
}

/** Routes Pi's `session_before_compact` to the host summarizer; `onFailure` gets the reason a summary failed. */
export function compactionSummaryExtension(
  summarize: (request: CompactionSummaryEventRequest) => ReturnType<CompactionSummarizer>,
  onFailure: (message: string) => void
): ExtensionFactory {
  return (pi) => {
    pi.on('session_before_compact', async (event, ctx) => {
      const { preparation, signal } = event
      try {
        const result = await summarize({
          reason: event.reason,
          sessionId: ctx.sessionManager.getSessionId(),
          model: ctx.model!,
          messages: transformMessages(
            convertToLlm([...preparation.messagesToSummarize, ...preparation.turnPrefixMessages]),
            ctx.model!
          ),
          ...(preparation.previousSummary === undefined ? {} : { previousSummary: preparation.previousSummary }),
          ...(event.customInstructions === undefined ? {} : { instructions: event.customInstructions }),
          signal
        })
        const generated = typeof result === 'string' ? result : result.summary
        if (!generated.trim()) throw new Error('The summarizer returned an empty summary')
        const summary = withFileSections(generated, preparation.fileOps, preparation.previousSummary)
        return {
          compaction: {
            summary,
            firstKeptEntryId: preparation.firstKeptEntryId,
            tokensBefore: preparation.tokensBefore,
            ...(typeof result === 'string' ? {} : { usage: result.usage })
          }
        }
      } catch (error) {
        // A throwing handler would make Pi fall back to its own summarizer on the session model.
        if (!signal.aborted) onFailure(error instanceof Error ? error.message : String(error))
        return { cancel: true }
      }
    })
  }
}
