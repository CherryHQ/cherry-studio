import { type AbortSignalLike, type DisposableStore, PluginError, PluginErrorCode } from '@cherrystudio/plugin-sdk'
import {
  type AgentPageContext,
  type AgentWindowCommands,
  createPluginApi,
  type PluginApi,
  type PluginNotificationInput
} from '@cherrystudio/plugin-sdk/api'
import { loggerService } from '@logger'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import { openExternalWebsite } from '@renderer/services/website'
import type { PluginHostCaller } from '@shared/ipc/schemas/plugin'

import { createIpcHostApiTransport } from './hostApiTransport'

const logger = loggerService.withContext('rendererPluginApi')

export interface RendererWindowCommandOverrides {
  readonly agent?: {
    readonly sessions?: Partial<AgentWindowCommands['sessions']>
    readonly turns?: {
      submit?(input: {
        readonly pluginId: string
        readonly sessionId: string
        readonly text: string
        readonly context?: readonly AgentPageContext[]
        readonly signal?: AbortSignalLike
        readonly dispatch: () => Promise<boolean>
      }): Promise<boolean>
    }
  }
}

export interface RendererPluginApiOptions {
  readonly isPublished?: () => boolean
  readonly isUserActive?: () => boolean
  readonly now?: () => number
  readonly externalUrlCooldowns?: Map<string, number>
}

const EXTERNAL_URL_COOLDOWN_MS = 1000
const defaultExternalUrlCooldowns = new Map<string, number>()

export function resetExternalUrlCooldownsForTest(): void {
  defaultExternalUrlCooldowns.clear()
}

const NOTIFICATION_LEVELS = new Set(['info', 'success', 'warn', 'error'])
const NOTIFICATION_KEYS = new Set(['level', 'title', 'description'])

function isNotificationLevel(value: unknown): value is PluginNotificationInput['level'] {
  return typeof value === 'string' && NOTIFICATION_LEVELS.has(value)
}

function parseNotificationInput(input: unknown): PluginNotificationInput {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'Invalid notification input', {
      outcome: 'not-dispatched'
    })
  }
  const proto = Object.getPrototypeOf(input)
  if (proto !== Object.prototype && proto !== null) {
    throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'Invalid notification input', {
      outcome: 'not-dispatched'
    })
  }
  for (const key of Object.keys(input)) {
    if (!NOTIFICATION_KEYS.has(key)) {
      throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'Invalid notification input', {
        outcome: 'not-dispatched'
      })
    }
  }
  const level = 'level' in input ? input.level : undefined
  const title = 'title' in input ? input.title : undefined
  const description = 'description' in input ? input.description : undefined
  if (
    !isNotificationLevel(level) ||
    typeof title !== 'string' ||
    title.length < 1 ||
    title.length > 256 ||
    (description !== undefined && (typeof description !== 'string' || description.length > 4096))
  ) {
    throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'Invalid notification input', {
      outcome: 'not-dispatched'
    })
  }
  return { level, title, description }
}

function parseExternalUrl(url: unknown): string {
  if (typeof url !== 'string' || url.length === 0 || url.length > 8192 || url.trim() !== url) {
    throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'Invalid external URL', {
      outcome: 'not-dispatched'
    })
  }
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'Invalid external URL', {
      outcome: 'not-dispatched'
    })
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.hostname.length === 0) {
    throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'Invalid external URL', {
      outcome: 'not-dispatched'
    })
  }
  return url
}

function parseSessionId(sessionId: unknown): string {
  if (typeof sessionId !== 'string' || sessionId.trim().length === 0 || sessionId.length > 256) {
    throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'Invalid session ID', {
      outcome: 'not-dispatched'
    })
  }
  return sessionId
}

/**
 * Create one scoped renderer `PluginApi` bound to `lifetime` and `caller`.
 * Window interaction overrides are optional; session navigation defaults to main IPC.
 */
export function createRendererPluginApi(
  lifetime: AbortSignalLike,
  caller: PluginHostCaller,
  windowOverrides?: RendererWindowCommandOverrides,
  options?: RendererPluginApiOptions
): PluginApi {
  const transport = createIpcHostApiTransport(caller)
  const sessionOverrides = windowOverrides?.agent?.sessions
  const turnSubmitOverride = caller.kind === 'plugin' ? windowOverrides?.agent?.turns?.submit : undefined
  return createPluginApi(transport, lifetime, {
    agent: {
      sessions: {
        open(id) {
          const sessionId = parseSessionId(id)
          if (sessionOverrides?.open) {
            sessionOverrides.open(sessionId)
            return
          }
          void ipcApi
            .request('navigation.focus_or_open_conversation', {
              target: { conversationType: 'agent', conversationId: sessionId },
              title: ''
            })
            .catch((error) => {
              logger.warn('Failed to open agent session conversation', error as Error, { sessionId })
            })
        },
        async requestDeletion(id) {
          const sessionId = parseSessionId(id)
          if (!sessionOverrides?.requestDeletion) {
            throw new PluginError(PluginErrorCode.UNAVAILABLE, 'Session deletion handler is unavailable')
          }
          return sessionOverrides.requestDeletion(sessionId)
        }
      },
      ...(turnSubmitOverride
        ? {
            turns: {
              submit: (input) =>
                turnSubmitOverride({
                  ...input,
                  pluginId: caller.kind === 'plugin' ? caller.pluginId : '',
                  sessionId: parseSessionId(input.sessionId)
                })
            }
          }
        : {})
    },
    files: { pickDirectory: () => ipcApi.request('file.select_folder', {}) },
    window: {
      notify(input) {
        const { level, title, description } = parseNotificationInput(input)
        if (level === 'error') toast.error({ title, description })
        else if (level === 'warn') toast.warning({ title, description })
        else if (level === 'success') toast.success({ title, description })
        else toast.info({ title, description })
      },
      async openExternalUrl(url) {
        const validatedUrl = parseExternalUrl(url)
        if (caller.kind === 'plugin') {
          const active = options?.isUserActive
            ? options.isUserActive()
            : globalThis.navigator?.userActivation?.isActive === true
          if (!active) {
            throw new PluginError(PluginErrorCode.PERMISSION_DENIED, 'User activation required', {
              outcome: 'not-dispatched'
            })
          }
          const cooldowns = options?.externalUrlCooldowns ?? defaultExternalUrlCooldowns
          const currentNow = (options?.now ?? (() => performance.now()))()
          const lastOpen = cooldowns.get(caller.pluginId) ?? -Infinity
          if (currentNow - lastOpen < EXTERNAL_URL_COOLDOWN_MS) {
            throw new PluginError(PluginErrorCode.RATE_LIMITED, 'External URL requests are rate limited', {
              outcome: 'not-dispatched'
            })
          }
          cooldowns.set(caller.pluginId, currentNow)
        }
        await openExternalWebsite(validatedUrl)
      }
    }
  })
}

/** Build a `PluginApi` scoped to one active UI plugin generation and its disposal store. */
export function activatePluginApi(
  pluginId: string,
  generation: number,
  store: DisposableStore,
  windowOverrides?: RendererWindowCommandOverrides,
  options?: RendererPluginApiOptions
): PluginApi {
  const lifetime = new AbortController()
  store.addCleanup(() => lifetime.abort())
  const signal = lifetime.signal
  const availability: AbortSignalLike = {
    get aborted() {
      return signal.aborted || options?.isPublished?.() === false
    },
    addEventListener: signal.addEventListener.bind(signal),
    removeEventListener: signal.removeEventListener.bind(signal)
  }
  return createRendererPluginApi(availability, { kind: 'plugin', pluginId, generation }, windowOverrides, options)
}

/** Build a host-privileged `PluginApi` bound to an explicit caller-owned `AbortSignal`. */
export function createHostPluginApi(
  lifetime: AbortSignal,
  windowOverrides?: RendererWindowCommandOverrides,
  options?: RendererPluginApiOptions
): PluginApi {
  return createRendererPluginApi(lifetime, { kind: 'host' }, windowOverrides, options)
}
