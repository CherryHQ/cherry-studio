import * as z from 'zod'

import { PluginError, PluginErrorCode } from '@cherrystudio/plugin-sdk'
import { loggerService } from '@logger'
import { SafeNameSchema } from '@shared/data/types/file'
import { pluginApiVersion } from '@shared/utils/pluginManifest'

const actions = {
  notify: z.strictObject({
    level: z.enum(['info', 'success', 'warn', 'error']),
    title: z.string().min(1).max(256),
    description: z.string().max(4096).optional()
  }),
  openExternalUrl: z.strictObject({ url: z.url({ protocol: /^https?$/ }).max(8192) }),
  saveFile: z.strictObject({
    name: SafeNameSchema,
    content: z.string().max(1024 * 1024)
  }),
  sendMessage: z.strictObject({ sessionId: z.string().min(1), text: z.string().min(1).max(65536) }),
  updateResource: z.strictObject({
    resourceId: z.string().min(1),
    value: z.strictObject({ name: z.string().trim().min(1).max(256) })
  })
}
type Action = keyof typeof actions
type Surface = 'worker' | 'panel' | 'editor'
type ActionInput<K extends Action> = z.output<(typeof actions)[K]>
type HostActions = { [K in Action]?: (input: ActionInput<K>) => void | Promise<void> }
interface ResourceGate {
  owner(resourceId: string): Promise<string | null>
  confirm(pluginId: string, resourceId: string, input: ActionInput<'updateResource' | 'sendMessage'>): Promise<boolean>
}

const allowed: Record<Surface, ReadonlySet<Action>> = {
  worker: new Set(['notify', 'updateResource']),
  panel: new Set(['notify', 'openExternalUrl', 'saveFile', 'sendMessage', 'updateResource']),
  editor: new Set(['notify', 'openExternalUrl', 'saveFile', 'updateResource'])
}

/** One per window. Identity, surface, ownership and activation are supplied by the host, never the payload. */
export class PluginHostBridge {
  readonly apiVersion = pluginApiVersion
  constructor(
    private readonly handlers: HostActions,
    private readonly resources?: ResourceGate,
    private readonly active: () => boolean = () => navigator.userActivation?.isActive === true,
    private readonly lastActivation = new Map<string, number>()
  ) {}
  withResources(handlers: Required<Pick<HostActions, 'sendMessage' | 'updateResource'>>, gate: ResourceGate) {
    return new PluginHostBridge({ ...this.handlers, ...handlers }, gate, this.active, this.lastActivation)
  }
  has(surface: Surface, action: Action): boolean {
    return (
      allowed[surface]?.has(action) === true &&
      typeof this.handlers[action] === 'function' &&
      ((action !== 'updateResource' && action !== 'sendMessage') || !!this.resources)
    )
  }
  async invoke<K extends Action>(pluginId: string, surface: Surface, action: K, input: unknown): Promise<void> {
    const logger = loggerService.withContext(`plugin:${pluginId}`)
    try {
      if (!this.has(surface, action))
        throw new PluginError(PluginErrorCode.PERMISSION_DENIED, 'Host action not available')
      const parsed = actions[action].safeParse(input)
      if (!parsed.success) throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'Invalid host action input')
      if (action !== 'notify') {
        if (!this.active() && action !== 'updateResource')
          throw new PluginError(PluginErrorCode.PERMISSION_DENIED, 'User activation required')
        const now = performance.now()
        if (now - (this.lastActivation.get(pluginId) ?? -Infinity) < 1000)
          throw new PluginError(PluginErrorCode.RATE_LIMITED)
        this.lastActivation.set(pluginId, now)
      }
      if ('resourceId' in parsed.data || 'sessionId' in parsed.data) {
        const id = 'resourceId' in parsed.data ? parsed.data.resourceId : parsed.data.sessionId
        if (
          !this.resources ||
          ((await this.resources.owner(id)) !== pluginId && !(await this.resources.confirm(pluginId, id, parsed.data)))
        )
          throw new PluginError(PluginErrorCode.PERMISSION_DENIED, 'User confirmation required')
      }
      logger.info('Host action authorized', { surface, action })
      await this.handlers[action]?.(parsed.data as ActionInput<K>)
    } catch (error) {
      logger.warn('Host action failed', { surface, action })
      throw error
    }
  }
}
