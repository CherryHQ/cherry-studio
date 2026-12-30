import { type RefCallback, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, ScrollArea } from '@cherrystudio/ui'
import { usePreference } from '@data/hooks/usePreference'
import { loggerService } from '@logger'
import { AgentConversation } from '@renderer/hooks/plugins/agentScope'
import { useCurrentTabId } from '@renderer/hooks/tab'
import { useTheme } from '@renderer/hooks/useTheme'
import { ipcApi } from '@renderer/ipc'
import { composerReplyDraftService } from '@renderer/services/ComposerReplyDraftService'
import { createRendererPluginApi } from '@renderer/services/plugins/rendererPluginApi'
import { getPluginI18nNamespace } from '@renderer/utils/pluginUi'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'
import { ThemeMode } from '@shared/data/preference/preferenceTypes'
import type { EventPayload, InputFor, OutputFor } from '@shared/ipc/types'

import { createCherryPluginWindowCommands } from './cherryPluginWindowCommands'

const logger = loggerService.withContext('PluginPage')
const closePage = (id: string) => void ipcApi.request('plugin.page.close', { id }).catch(() => {})

type WindowAction = Extract<OutputFor<'plugin.page.decide'>, { kind: 'window' }>['action']
type Conversation = Extract<WindowAction, { kind: 'conversation' }>
type Completion = Omit<InputFor<'plugin.page.complete'>, 'id' | 'token'>
type View = OutputFor<'plugin.page.open'> & {
  signal: AbortSignal
  attach: RefCallback<HTMLWebViewElement>
}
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
  const [denied] = usePreference('plugin.official.denied_access')
  const latestToken = useRef<string | null>(null)
  const [action, setAction] = useState<EventPayload<'plugin.page.pending'>['action']>(null)
  const [result, setResult] = useState<'success' | 'error' | null>(null)
  const [attempt, retry] = useState(0)
  // The opening theme is a hint. Keep the current selection and form on host theme changes.
  const [input] = useState(() => ({ pluginId, generation, route, dark: theme === ThemeMode.dark }))
  useLayoutEffect(() => {
    const controller = new AbortController()
    let id: string | undefined
    const retire = () => {
      controller.abort()
      latestToken.current = null
      setConversation(undefined)
      setAction(null)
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
    const off = ipcApi.on('plugin.page.closed', (event) => {
      if (event.id === id) retire()
    })
    const offAction = ipcApi.on('plugin.page.pending', (event) => {
      if (event.id !== id) return
      latestToken.current = event.action?.token ?? null
      setAction(event.action)
      setResult(null)
    })
    setConversation(undefined)
    setView(undefined)
    setAction(null)
    setResult(null)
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
    return () => {
      controller.abort()
      latestToken.current = null
      offAction()
      off()
      if (id) closePage(id)
    }
  }, [input, attempt])
  if (view === undefined)
    return (
      <p role="status" className="p-3 text-sm text-muted-foreground">
        {t('common.loading')}
      </p>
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
  async function applyWindowAction(command: WindowAction, signal: AbortSignal): Promise<Completion> {
    const api = createRendererPluginApi(
      signal,
      { kind: 'plugin', pluginId, generation },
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
        await api.window.openExternalUrl(command.url)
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
  const decide = async (accept: boolean) => {
    const { id, signal } = view
    if (!action || latestToken.current !== action.token || signal.aborted) return
    setAction(null)
    try {
      const approve = accept && navigator.onLine
      const session = action.kind === 'quote' && route.kind !== 'launchpad' ? route.scope.sessionId : undefined
      const topic = session && buildAgentSessionTopicId(session)
      const destination = topic && composerReplyDraftService.getDestination(tabId, topic)
      const response = await ipcApi.request('plugin.page.decide', { id, token: action.token, accept: approve })
      if (!accept || latestToken.current !== action.token) return
      if (!approve) throw new Error('Offline')
      if (response.kind !== 'done') {
        let completion: Completion = { status: 'error' }
        try {
          if (!navigator.onLine || signal.aborted) throw new Error('Inactive owner')
          if (response.kind === 'quote') {
            if (
              response.sessionId !== session ||
              !destination ||
              composerReplyDraftService.getDestination(tabId, topic) !== destination ||
              !destination({ selectedText: response.selectedText, text: '' })
            )
              throw new Error('Inactive composer')
            completion = { status: 'done' }
          } else {
            completion = await applyWindowAction(response.action, signal)
          }
        } finally {
          await ipcApi.request('plugin.page.complete', { id, token: action.token, ...completion })
        }
        if (completion.status === 'cancelled') return
      }
      if (latestToken.current === action.token) setResult('success')
    } catch {
      if (latestToken.current === action.token) setResult('error')
    }
  }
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
      {action ? (
        <div key={action.token} className="border-t border-border p-3">
          <ScrollArea className="mb-2 max-h-32">
            <pre className="text-xs break-words whitespace-pre-wrap">{action.preview}</pre>
          </ScrollArea>
          <div className="flex justify-end gap-2">
            <Button size="sm" variant="outline" onClick={() => void decide(false)}>
              {t('common.cancel')}
            </Button>
            <Button size="sm" onClick={() => void decide(true)}>
              {action.kind === 'quote' ? t('selection.action.builtin.quote') : t('common.confirm')}
            </Button>
          </div>
        </div>
      ) : (
        result && (
          <p className="border-t border-border px-3 py-2 text-xs" role="status">
            {result === 'success' ? t('common.success') : t('common.save_failed')}
          </p>
        )
      )}
    </div>
  )
}
