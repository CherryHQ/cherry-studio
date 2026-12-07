import { acpConfigRecord, type AcpJsonModelProfile } from '@cherrystudio/agent-runtime-acp/profile'
import type { AcpHarnessAdapter } from '@cherrystudio/agent-runtime-acp/v1'

import { qwenCli } from './cli'

function qwenModelId(model: string) {
  return model + '(openai)'
}

const qwenProfile = {
  format: 'json',
  target: qwenCli.modelConfig.target,
  writeModel: (_doc, model) => [[['model', 'name'], model]],
  readModel(doc) {
    const model = acpConfigRecord(doc.model)?.name
    return typeof model === 'string' && model ? model : undefined
  }
} satisfies AcpJsonModelProfile

type QwenPromptSuggestionNotification = {
  sessionId: string
  suggestion: string
  promptId?: string
}

const qwenSuggestionNotification = {
  parse(value: unknown): QwenPromptSuggestionNotification | undefined {
    const record = acpConfigRecord(value)
    if (!record || typeof record.sessionId !== 'string' || typeof record.suggestion !== 'string') return undefined
    const suggestion = record.suggestion.trim()
    if (!suggestion) return undefined
    return {
      sessionId: record.sessionId,
      suggestion,
      ...(typeof record.promptId === 'string' && record.promptId ? { promptId: record.promptId } : {})
    }
  }
}

/** Tracks post-turn Qwen prompt suggestions pushed asynchronously over ACP notifications. */
class QwenPromptSuggestion {
  private state: 'idle' | 'in-flight' | 'awaiting' | 'ready' = 'idle'
  private text = ''
  private lastPromptId: string | undefined
  private readonly listeners = new Set<(text: string) => void>()

  private settle(text: string): void {
    const waiting = [...this.listeners]
    this.listeners.clear()
    for (const listener of waiting) listener(text)
  }

  clear(): void {
    this.state = 'idle'
    this.text = ''
    this.settle('')
  }

  beginPrompt(): void {
    this.text = ''
    this.settle('')
    this.state = 'in-flight'
  }

  finishPrompt(stopReason: string): void {
    if (stopReason === 'end_turn') {
      this.text = ''
      this.state = 'awaiting'
    } else {
      this.clear()
    }
  }

  abortPrompt(): void {
    if (this.state === 'in-flight') this.clear()
  }

  accept(suggestion: string, promptId?: string): void {
    const trimmed = suggestion.trim()
    if (!trimmed || this.state !== 'awaiting') return
    if (promptId && promptId === this.lastPromptId) return
    this.text = trimmed
    this.state = 'ready'
    if (promptId) this.lastPromptId = promptId
    this.settle(trimmed)
  }

  read(signal: AbortSignal): Promise<string> {
    if (signal.aborted) return Promise.resolve('')
    if (this.state === 'ready') return Promise.resolve(this.text)
    if (this.state !== 'awaiting') return Promise.resolve('')
    return new Promise((resolve) => {
      const finish = (text: string) => {
        signal.removeEventListener('abort', abort)
        this.listeners.delete(finish)
        resolve(text)
      }
      const abort = () => finish('')
      this.listeners.add(finish)
      signal.addEventListener('abort', abort, { once: true })
    })
  }
}

const messageCommands = new Set(['btw', 'init', 'insight', 'learn', 'summary'])

export function createQwenAcpAdapter(): AcpHarnessAdapter {
  const sessions = new Map<string, QwenPromptSuggestion>()
  const getSession = (sessionId: string) => {
    let latch = sessions.get(sessionId)
    if (!latch) {
      latch = new QwenPromptSuggestion()
      sessions.set(sessionId, latch)
    }
    return latch
  }

  return {
    registerProtocol(host) {
      host.onNotification('qwen/notify/session/prompt-suggestion', qwenSuggestionNotification, (event) => {
        if (event) sessions.get(event.sessionId)?.accept(event.suggestion, event.promptId)
      })
      return (sessionId) => {
        const latch = getSession(sessionId)
        latch.beginPrompt()
        return {
          read: (response) => {
            latch.finishPrompt(response.stopReason)
            return undefined
          },
          release: () => latch.abortPrompt()
        }
      }
    },
    bind({ sessionId }) {
      const latch = getSession(sessionId)
      return {
        describeCommand({ name, _meta }) {
          const source = _meta?.source
          const aliases = Array.isArray(_meta?.altNames)
            ? _meta.altNames.filter((alias): alias is string => typeof alias === 'string' && /^[^/\s]+$/.test(alias))
            : []
          const isSkill = source === 'skill-dir-command' || source === 'bundled-skill'
          const isMessage =
            !isSkill && (messageCommands.has(name) || (typeof source === 'string' && source !== 'builtin-command'))
          const argsAsMessage = !isSkill && !isMessage && name === 'compress'
          return {
            ...(isSkill ? { skill: true } : {}),
            ...(isMessage ? { submitAsMessage: true } : {}),
            ...(argsAsMessage ? { argsAsMessage: true } : {}),
            ...(aliases.length > 0 && { aliases })
          }
        },
        predictPrompt: (signal) => latch.read(signal),
        close() {
          latch.clear()
          sessions.delete(sessionId)
        }
      }
    }
  }
}

export const qwenPreset = {
  id: qwenCli.id,
  profile: qwenProfile,
  catalogId: qwenModelId,
  protocol: createQwenAcpAdapter
} as const
