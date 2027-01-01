import { type RefCallback, use, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Skeleton } from '@cherrystudio/ui'
import { usePreference } from '@data/hooks/usePreference'
import { loggerService } from '@logger'
import { ActivityLifecycleContext } from '@renderer/components/layout/KeepAliveActivity'
import { AgentConversation } from '@renderer/hooks/plugins/agentScope'
import { useCurrentTabId } from '@renderer/hooks/tab'
import { useTheme } from '@renderer/hooks/useTheme'
import { ipcApi } from '@renderer/ipc'
import { composerReplyDraftService } from '@renderer/services/ComposerReplyDraftService'
import { createRendererPluginApi } from '@renderer/services/plugins/rendererPluginApi'
import { openExternalWebsite } from '@renderer/services/website'
import { getPluginI18nNamespace } from '@renderer/utils/pluginUi'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'
import { ThemeMode } from '@shared/data/preference/preferenceTypes'
import type { EventPayload, InputFor, OutputFor } from '@shared/ipc/types'

import { createCherryPluginWindowCommands } from './cherryPluginWindowCommands'

const logger = loggerService.withContext('PluginPage')
const closePage = (id: string) => void ipcApi.request('plugin.page.close', { id }).catch(() => {})

type HostAction = EventPayload<'plugin.page.action'>['action']
type WindowAction = Extract<HostAction, { kind: 'window' }>['action']
type Conversation = Extract<WindowAction, { kind: 'conversation' }>
type Completion = Omit<InputFor<'plugin.page.complete'>, 'id' | 'token'>
type View = OutputFor<'plugin.page.open'> & {
  signal: AbortSignal
  attach: RefCallback<HTMLWebViewElement>
}
type ActionOwner = { controller: AbortController }
type Props = Omit<InputFor<'plugin.page.open'>, 'dark' | 'force'> & { label: string }

export function PluginPage(props: Props) {
  return <PageInstance key={JSON.stringify(props)} {...props} />
}

function PageInstance({ pluginId, generation, route, label }: Props) {
  const { t } = useTranslation()
  const { theme } = useTheme()
  const [view, setView] = useState<View | null>()
  const [conversation, setConversation] = useState<Conversation>()
  const tabId = useCurrentTabId()
  const tabIdRef = useRef(tabId)
  useLayoutEffect(() => {
    tabIdRef.current = tabId
  }, [tabId])
  const [denied] = usePreference('plugin.official.denied_access')
  const activity = use(ActivityLifecycleContext)
  const suspended = useRef<{ reclaim: () => void; disconnect: () => void } | null>(null)
  const visible = useRef<ActionOwner | null>(null)
  const [attempt, retry] = useState(0)
  // The opening theme is a hint. Keep the current selection and form on host theme changes.
  const [input] = useState(() => ({ pluginId, generation, route, dark: theme === ThemeMode.dark }))
  // Host actions dispatched to a page end on hide, even when the guest stays attached.
  useLayoutEffect(() => {
    if (!view) return
    const owner: ActionOwner = { controller: new AbortController() }
    visible.current = owner
    return () => {
      visible.current = null
      owner.controller.abort()
    }
  }, [view])

  useEffect(() => {
    if (suspended.current) {
      const { reclaim, disconnect } = suspended.current
      suspended.current = null
      reclaim()
      return disconnect
    }

    const controller = new AbortController()
    let id: string | undefined
    const retire = () => {
      controller.abort()
      setConversation(undefined)
      id = undefined
      setView(null)
    }
    const attach: View['attach'] = (element) => {
      if (!element) return
      const onClose = () => {
        if (!id) return
        logger.warn('Plugin page requested closure', { pluginId: input.pluginId })
        closePage(id)
        retire()
      }
      element.addEventListener('close', onClose, { once: true })
      return () => element.removeEventListener('close', onClose)
    }
    const applyWindowAction = async (command: WindowAction, signal: AbortSignal): Promise<Completion> => {
      const api = createRendererPluginApi(
        signal,
        { kind: 'plugin', pluginId: input.pluginId, generation: input.generation },
        createCherryPluginWindowCommands()
      )
      switch (command.kind) {
        case 'workspace': {
          const path = await api.files.pickDirectory()
          if (!path || signal.aborted) return { status: 'cancelled' }
          const workspace = await api.workspace.register(path)
          return { status: 'done', workspaceId: workspace.id }
        }
        case 'link':
          await openExternalWebsite(command.url)
          break
        case 'delete-session':
          if (!(await api.agent.sessions.requestDeletion(command.sessionId))) return { status: 'cancelled' }
          setConversation((current) => (current?.sessionId === command.sessionId ? undefined : current))
          break
        case 'open-session':
          api.agent.sessions.open(command.sessionId)
          break
        case 'conversation':
          setConversation(command)
          break
      }
      return { status: 'done' }
    }
    const runHostAction = async (pageId: string, token: string, hostAction: HostAction, owner: ActionOwner) => {
      const signal = AbortSignal.any([controller.signal, owner.controller.signal])
      let completion: Completion = { status: 'error' }
      try {
        if (signal.aborted || visible.current !== owner) {
          completion = { status: 'cancelled' }
          return
        }
        if (hostAction.kind === 'quote') {
          const session = input.route.kind !== 'launchpad' ? input.route.scope.sessionId : undefined
          const topic = session && buildAgentSessionTopicId(session)
          const destination = topic && composerReplyDraftService.getDestination(tabIdRef.current, topic)
          if (
            !navigator.onLine ||
            hostAction.sessionId !== session ||
            !destination ||
            !destination({ selectedText: hostAction.selectedText, text: '' })
          ) {
            completion = { status: 'error' }
            return
          }
          completion = { status: 'done' }
        } else {
          completion = await applyWindowAction(hostAction.action, signal)
        }
      } catch {
        completion = signal.aborted ? { status: 'cancelled' } : { status: 'error' }
      } finally {
        if (!controller.signal.aborted) {
          void ipcApi.request('plugin.page.complete', { id: pageId, token, ...completion }).catch(() => {})
        }
      }
    }
    const off = ipcApi.on('plugin.page.closed', (event) => {
      if (event.id === id) retire()
    })
    const offAction = ipcApi.on('plugin.page.action', (event) => {
      if (event.id !== id) return
      const owner = visible.current
      if (!owner || controller.signal.aborted) {
        void ipcApi
          .request('plugin.page.complete', { id: event.id, token: event.token, status: 'cancelled' })
          .catch(() => {})
        return
      }
      void runHostAction(event.id, event.token, event.action, owner)
    })
    setConversation(undefined)
    setView(undefined)
    void ipcApi.request('plugin.page.open', attempt ? { ...input, force: true } : input).then(
      (result) => {
        if (controller.signal.aborted) {
          closePage(result.id)
          return
        }
        id = result.id
        setView({ ...result, signal: controller.signal, attach })
      },
      () => {
        if (!controller.signal.aborted) setView(null)
      }
    )
    const dispose = () => {
      controller.abort()
      offAction()
      off()
      if (id) closePage(id)
    }
    const disconnect = () => {
      // Keep the guest and its revocation listener together until the tab closes or reclaims them.
      if (activity?.isHidden() && id) suspended.current = { reclaim: activity.onSuspendedCleanup(dispose), disconnect }
      else dispose()
    }
    return disconnect
  }, [activity, input, attempt])
  if (view === undefined)
    return (
      <div role="status" aria-label={t('common.loading')} className="flex flex-col gap-3 p-4">
        <Skeleton className="h-4 w-32" />
        <Skeleton className="h-3 w-2/3" />
        <Skeleton className="h-3 w-1/2" />
      </div>
    )
  if (view === null)
    return (
      <div
        role="alert"
        className="flex h-full flex-col items-center justify-center gap-3 text-sm text-muted-foreground">
        {t('webview.browser.load_failed')}
        <Button variant="outline" size="sm" onClick={() => retry((n) => n + 1)}>
          {t('common.retry')}
        </Button>
      </div>
    )
  return (
    <div className="flex h-full min-h-0 flex-1 flex-col">
      <div className="flex min-h-0 flex-1">
        <webview
          ref={view.attach}
          key={view.id}
          aria-label={t(label, { ns: getPluginI18nNamespace(pluginId), defaultValue: label })}
          src={view.src}
          partition={view.partition}
          className="flex h-full min-h-0 min-w-0 flex-1"
        />
        {conversation && (
          <aside className="h-full w-[420px] max-w-[58%] border-l border-border">
            <AgentConversation
              sessionId={conversation.sessionId}
              getContext={() =>
                conversation.context && !denied?.[pluginId]?.includes('agent.context.provide')
                  ? [conversation.context]
                  : []
              }
              toolbar={
                <div className="flex min-w-0 flex-1 items-center gap-2">
                  <span className="flex-1 truncate text-sm font-medium">{conversation.title}</span>
                  <Button variant="ghost" size="sm" onClick={() => setConversation(undefined)}>
                    {t('common.close')}
                  </Button>
                </div>
              }
            />
          </aside>
        )}
      </div>
    </div>
  )
}
