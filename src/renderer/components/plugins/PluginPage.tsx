import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { getPluginI18nNamespace } from '@cherrystudio/plugin-sdk/ui'
import { Button, ScrollArea } from '@cherrystudio/ui'
import { useCurrentTabId } from '@renderer/hooks/tab'
import { useTheme } from '@renderer/hooks/useTheme'
import { ipcApi } from '@renderer/ipc'
import { composerReplyDraftService } from '@renderer/services/ComposerReplyDraftService'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'
import { ThemeMode } from '@shared/data/preference/preferenceTypes'
import type { EventPayload, InputFor, OutputFor } from '@shared/ipc/types'

type View = OutputFor<'plugin.page.open'>
type Props = Omit<InputFor<'plugin.page.open'>, 'dark'> & { label: string }

export function PluginPage(props: Props) {
  return <PageInstance key={JSON.stringify(props)} {...props} />
}

function PageInstance({ pluginId, generation, route, label }: Props) {
  const { t } = useTranslation()
  const { theme } = useTheme()
  const [view, setView] = useState<View | null>()
  const tabId = useCurrentTabId()
  const attached = useRef<string | null>(null)
  const [action, setAction] = useState<EventPayload<'plugin.page.pending'>['action']>(null)
  const [result, setResult] = useState<'success' | 'error' | null>(null)
  const [attempt, retry] = useState(0)
  // The opening theme is a hint. Keep the current selection and form on host theme changes.
  const [input] = useState(() => ({ pluginId, generation, route, dark: theme === ThemeMode.dark }))
  useEffect(() => {
    let live = true
    let id: string | undefined
    const close = (id: string) => void ipcApi.request('plugin.page.close', { id }).catch(() => {})
    const off = ipcApi.on('plugin.page.closed', (event) => {
      if (event.id === id) {
        attached.current = null
        setAction(null)
        id = undefined
        setView(null)
      }
    })
    const offAction = ipcApi.on('plugin.page.pending', (event) => {
      if (event.id !== id) return
      setAction(event.action)
      setResult(null)
    })
    setView(undefined)
    setResult(null)
    void ipcApi.request('plugin.page.open', input).then(
      (result) => {
        if (!live) {
          close(result.id)
          return
        }
        id = result.id
        attached.current = id
        setView(result)
      },
      () => {
        if (live) setView(null)
      }
    )
    return () => {
      live = false
      attached.current = null
      offAction()
      off()
      if (id) close(id)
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
  const decide = async (accept: boolean) => {
    if (!action || !view) return
    const { id } = view
    setAction(null)
    try {
      const approve = accept && navigator.onLine
      const response = await ipcApi.request('plugin.page.decide', { id, token: action.token, accept: approve })
      if (accept && !approve) throw new Error('Offline')
      if (!accept || attached.current !== id) return
      if (response.kind === 'quote') {
        const destination =
          route.kind !== 'launchpad' &&
          route.scope.sessionId === response.sessionId &&
          composerReplyDraftService.getDestination(tabId, buildAgentSessionTopicId(response.sessionId))
        if (!destination || !destination({ selectedText: response.selectedText, text: '' }))
          throw new Error('Inactive composer')
      }
      setResult('success')
    } catch {
      if (attached.current === id) setResult('error')
    }
  }
  return (
    <div className="flex h-full min-h-0 flex-1 flex-col">
      <webview
        key={view.id}
        aria-label={t(label, { ns: getPluginI18nNamespace(pluginId), defaultValue: label })}
        src={view.src}
        partition={view.partition}
        className="flex h-full min-h-0 w-full flex-1"
      />
      {action ? (
        <div key={action.token} className="border-t border-border p-3">
          <ScrollArea className="mb-2 max-h-32">
            <pre className="whitespace-pre-wrap break-words text-xs">{action.preview}</pre>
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
