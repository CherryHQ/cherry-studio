import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { getPluginI18nNamespace } from '@cherrystudio/plugin-sdk/ui'
import { Button } from '@cherrystudio/ui'
import { useTheme } from '@renderer/hooks/useTheme'
import { ipcApi } from '@renderer/ipc'
import { ThemeMode } from '@shared/data/preference/preferenceTypes'
import type { InputFor, OutputFor } from '@shared/ipc/types'

type View = OutputFor<'plugin.page.open'>
type Props = Omit<InputFor<'plugin.page.open'>, 'dark'> & { label: string }

export function PluginPage(props: Props) {
  return <PageInstance key={JSON.stringify(props)} {...props} />
}

function PageInstance({ pluginId, generation, route, label }: Props) {
  const { t } = useTranslation()
  const { theme } = useTheme()
  const [view, setView] = useState<View | null>()
  const [attempt, retry] = useState(0)
  // The opening theme is a hint. Keep the current selection and form on host theme changes.
  const [input] = useState(() => ({ pluginId, generation, route, dark: theme === ThemeMode.dark }))
  useEffect(() => {
    let live = true
    let id: string | undefined
    const close = (id: string) => void ipcApi.request('plugin.page.close', { id }).catch(() => {})
    const off = ipcApi.on('plugin.page.closed', (event) => {
      if (event.id === id) {
        id = undefined
        setView(null)
      }
    })
    setView(undefined)
    void ipcApi.request('plugin.page.open', input).then(
      (result) => {
        if (!live) {
          close(result.id)
          return
        }
        id = result.id
        setView(result)
      },
      () => {
        if (live) setView(null)
      }
    )
    return () => {
      live = false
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
  return (
    <webview
      key={view.id}
      aria-label={t(label, { ns: getPluginI18nNamespace(pluginId), defaultValue: label })}
      src={view.src}
      partition={view.partition}
      className="flex h-full min-h-0 w-full flex-1"
    />
  )
}
