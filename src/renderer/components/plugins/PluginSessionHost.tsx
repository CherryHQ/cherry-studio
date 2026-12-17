import { createContext, use, useLayoutEffect, useMemo, useSyncExternalStore, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'

import { PluginError, PluginErrorCode } from '@cherrystudio/plugin-sdk'
import type { PluginHostBridge } from '@renderer/services/plugins/PluginHostBridge'
import { popup } from '@renderer/services/popup'

type Sender = (message: { text: string }) => Promise<boolean>
type Session = {
  id: string
  name: string
  rename: (name: string) => Promise<void>
  send?: Sender
  listeners: Set<() => void>
}
export const PluginPanelSessionContext = createContext<string | null | undefined>(undefined)
const SessionContext = createContext<Session | null>(null)

export function PluginSessionHost({
  session,
  rename,
  children
}: {
  session: { id: string; name: string } | null
  rename: (id: string, name: string) => Promise<void>
  children: ReactNode
}) {
  const id = session?.id
  const name = session?.name
  const value = useMemo<Session | null>(
    () => (id ? { id, name: name ?? '', rename: (next) => rename(id, next), listeners: new Set() } : null),
    [id, name, rename]
  )
  return <SessionContext value={value}>{children}</SessionContext>
}

export function useRegisterPluginSender(id: string, send: Sender | undefined) {
  const session = use(SessionContext)
  useLayoutEffect(() => {
    if (!session || session.id !== id || !send) return
    session.send = send
    for (const notify of session.listeners) notify()
    return () => {
      delete session.send
      for (const notify of session.listeners) notify()
    }
  }, [session, id, send])
}

export function usePluginSessionBridge(
  base: PluginHostBridge,
  pluginId: string | null,
  enabled: (id: string) => boolean
) {
  const panel = use(PluginPanelSessionContext)
  const current = use(SessionContext)
  const session = current && panel === current.id ? current : null
  const surface = panel === undefined ? ('editor' as const) : ('panel' as const)
  const canSend = useSyncExternalStore(
    (listener) => {
      session?.listeners.add(listener)
      return () => {
        session?.listeners.delete(listener)
      }
    },
    () => !!session?.send
  )
  const { t } = useTranslation()
  const scope = useMemo(() => ({ active: true, session, pluginId, panel }), [session, pluginId, panel])
  useLayoutEffect(() => {
    scope.active = true
    return () => {
      scope.active = false
    }
  }, [scope])
  return useMemo(() => {
    const valid = () => !!pluginId && scope.active && scope.panel !== null && enabled(pluginId)
    const available = (action: string) => valid() && (action !== 'sendMessage' || (canSend && !!session?.send))
    if (!session) return { bridge: base, available, surface }
    const check = (id: string) => {
      if (!valid() || id !== session.id) throw new PluginError(PluginErrorCode.PERMISSION_DENIED)
    }
    const bridge = base.withResources(
      {
        sendMessage: async ({ sessionId, text }) => {
          check(sessionId)
          if (!(await session.send?.({ text }))) throw new PluginError(PluginErrorCode.UNAVAILABLE)
        },
        updateResource: async ({ resourceId, value }) => {
          check(resourceId)
          await session.rename(value.name)
        }
      },
      {
        async owner(id) {
          check(id)
          // Agent sessions belong to the user. Plugins cannot grant themselves ownership.
          return null
        },
        async confirm(plugin, id, input) {
          check(id)
          if ('text' in input && !session.send) throw new PluginError(PluginErrorCode.PERMISSION_DENIED)
          const label = 'text' in input ? t('chat.input.send') : t('common.rename')
          return popup.confirm({
            title: label,
            content: (
              <div className="space-y-2">
                <div>
                  {t('settings.plugins.title')} · {plugin}
                </div>
                <div>
                  {session.name} ({id})
                </div>
                <pre className="max-h-60 overflow-auto whitespace-pre-wrap">
                  {'text' in input ? input.text : input.value.name}
                </pre>
              </div>
            ),
            okText: label,
            cancelText: t('common.cancel')
          })
        }
      }
    )
    return { bridge, available, surface }
  }, [base, session, pluginId, scope, enabled, t, surface, canSend])
}
