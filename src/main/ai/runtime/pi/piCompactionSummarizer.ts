import type { Message } from '@earendil-works/pi-ai'

import type { CompactionSummarizer, CompactionSummaryRequest } from '@cherrystudio/agent-runtime-pi'

import type { createPiGatewayModelBinding } from './gatewayModelBinding'
import { resolvePiSummaryInputBudget } from './piCompactionSettings'
import { loadPiAiOverflow, loadPiAiTranscript } from './piSdk'

type Binding = Awaited<ReturnType<typeof createPiGatewayModelBinding>>
type UsageCapture = () => { headers: Record<string, string>; release(): void }

const SUMMARY_SYSTEM_PROMPT =
  "Summarize this coding-agent conversation so the work can continue from the summary alone. Keep the user's original task, latest requests, decisions, file paths and unfinished work. If the transcript says earlier messages were omitted, state that the summary does not cover them."
const CHARS_PER_TOKEN = 4

type Part = { type: string; text?: string; name?: string; arguments?: unknown }

function serialize(message: Message): string {
  const body =
    typeof message.content === 'string'
      ? message.content
      : (message.content as readonly Part[])
          .map((part) =>
            part.type === 'text'
              ? (part.text ?? '')
              : part.type === 'toolCall'
                ? `tool call ${part.name}: ${JSON.stringify(part.arguments)}`
                : part.type === 'image'
                  ? '[image]'
                  : ''
          )
          .filter(Boolean)
          .join('\n')
  return `[${message.role}]\n${body}`
}

/** Keeps the first message (the initial task) and the newest messages that fit; the rest are counted as omitted. */
function fitTranscript(
  segments: readonly string[],
  budgetTokens: number
): { text: string; omitted: number; headTruncated: boolean } {
  const budget = budgetTokens * CHARS_PER_TOKEN
  const [first, ...rest] = segments
  const head = first === undefined ? [] : [first.slice(0, budget)]
  let remaining = budget - (head[0]?.length ?? 0)
  const tail: string[] = []
  let oversized = 0
  for (let i = rest.length - 1; i >= 0 && remaining > 0; i--) {
    const segment = rest[i]
    if (segment.length <= remaining) {
      remaining -= segment.length
      tail.unshift(segment)
    } else {
      const excerptLength = Math.max(1, Math.floor(remaining * 0.75))
      tail.unshift(segment.slice(-excerptLength))
      remaining -= excerptLength
      oversized++
    }
  }
  return {
    text: [...head, ...tail].join(`\n\n`),
    omitted: rest.length - tail.length + oversized,
    headTruncated: first !== undefined && first.length > budget
  }
}

async function complete(
  stream: CompactionSummaryRequest['stream'],
  binding: Binding,
  usage: UsageCapture,
  prompt: string,
  signal: AbortSignal
) {
  const captured = usage()
  try {
    const { normalizeContext } = await loadPiAiTranscript()
    const output = await stream(
      binding.model,
      normalizeContext({
        systemPrompt: SUMMARY_SYSTEM_PROMPT,
        messages: [{ role: 'user', content: prompt, timestamp: Date.now() }]
      }),
      { signal, maxTokens: binding.model.maxTokens, headers: captured.headers, cacheRetention: 'none' }
    )
    return await output.result()
  } finally {
    captured.release()
  }
}

/** Host summarizer for Pi compaction: bounds its own input and retries once on a real context overflow. */
export function createPiCompactionSummarizer(options: { binding: Binding; usage: UsageCapture }): CompactionSummarizer {
  const { binding } = options
  const { contextWindow, maxTokens } = binding.model
  return async (request) => {
    const { isContextOverflow } = await loadPiAiOverflow()
    let budget = resolvePiSummaryInputBudget(contextWindow, maxTokens)
    let previousPromptLength: number | undefined
    let previousOverflowMessage: string | undefined
    for (let attempt = 0; ; attempt++) {
      const maxChars = Math.max(64, budget * CHARS_PER_TOKEN - SUMMARY_SYSTEM_PROMPT.length - 256)
      const clip = (value: string | undefined, limit: number) => {
        if (!value) return ``
        return value.length <= limit ? value : `[Earlier text omitted]\n${value.slice(-Math.max(0, limit - 24))}`
      }
      const previous = clip(request.previousSummary, Math.floor(maxChars * 0.2))
      const instructions = clip(request.instructions, Math.floor(maxChars * 0.1))
      const framing = [
        previous ? `<previous-summary>\n${previous}\n</previous-summary>` : ``,
        instructions ? `Focus: ${instructions}` : ``
      ]
        .filter(Boolean)
        .join(`\n\n`)
      const transcriptBudget = Math.max(1, Math.floor((maxChars - framing.length - 200) / CHARS_PER_TOKEN))
      const { text, omitted, headTruncated } = fitTranscript(
        request.messages.map(serialize),
        Math.min(budget, transcriptBudget)
      )
      const prompt = [
        headTruncated ? `The first message was cut off to fit the summarizer window; its end is missing.` : ``,
        omitted > 0 ? `${omitted} earlier messages were omitted to fit the summarizer window.` : ``,
        framing,
        `<conversation>\n${text}\n</conversation>`
      ]
        .filter(Boolean)
        .join(`\n\n`)
        .slice(0, maxChars)
      if (attempt > 0 && previousPromptLength !== undefined && prompt.length >= previousPromptLength) {
        throw new Error(previousOverflowMessage ?? `Summary request ended: context overflow`)
      }
      const result = await complete(request.stream, binding, options.usage, prompt, request.signal)
      if (isContextOverflow(result, contextWindow)) {
        if (attempt === 0) {
          previousPromptLength = prompt.length
          previousOverflowMessage = result.errorMessage
          budget = Math.floor(budget / 2)
          continue
        }
        throw new Error(result.errorMessage ?? `Summary request ended: ${result.stopReason}`)
      }
      if (result.stopReason === 'stop') {
        const summary = result.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n')
        return { summary, usage: result.usage }
      }
      throw new Error(result.errorMessage ?? `Summary request ended: ${result.stopReason}`)
    }
  }
}
