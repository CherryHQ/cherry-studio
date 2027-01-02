import { TriangleAlert, X } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Button, Tooltip } from '@cherrystudio/ui'
import type { ComposerToolLauncher } from '@renderer/components/composer/toolLauncher'
import { useDictationLauncher } from '@renderer/components/composer/tools/definitions/dictationTool'
import { useOptionalQuickPanelSession } from '@renderer/components/QuickPanel'
import { DICTATION_RESTART_ERRORS, voiceTargetManager } from '@renderer/services/voice'

/** Sits above the composer after dictation failed or kept a result, with the reason and the ways to go on. */
export function DictationFailureNotice({ targetId, focusInput }: { targetId: string; focusInput: () => void }) {
  const { t } = useTranslation()
  const quickPanel = useOptionalQuickPanelSession()
  const { launcher, snapshot } = useDictationLauncher(t)

  const { phase, error, retryAvailable } = snapshot
  const kept = phase === 'recorded' || phase === 'recovery' || Boolean(retryAvailable)
  if (launcher.hidden || (phase !== 'failed' && !kept)) return null

  const submenuItem = (id: string) => launcher.submenu?.find((item) => item.id === id)
  const settings = submenuItem('dictation:open-settings')
  const discard = submenuItem('dictation:discard')
  const run = (item?: ComposerToolLauncher) => {
    if (quickPanel) item?.action?.({ quickPanel: quickPanel.getSnapshot(), source: 'root-panel' })
  }
  const proceed = () => {
    // The notice sits outside the input, so pressing it does not make this composer the target.
    if (!retryAvailable && !voiceTargetManager.markCurrent(targetId)) return
    run(launcher)
    focusInput()
  }

  return (
    <div
      role="status"
      data-ui="chat.composer.dictation-failure-notice"
      className="relative mb-1.5 flex flex-wrap items-center gap-2 border-[0.5px] border-border p-1.5 pl-3 backdrop-blur"
      style={{ borderRadius: 16, backgroundColor: 'color-mix(in srgb, var(--background) 88%, transparent)' }}>
      <TriangleAlert className="size-3.5 shrink-0 text-warning" aria-hidden />
      <div className="min-w-60 flex-1 text-xs text-foreground">{launcher.description}</div>
      <div className="ml-auto flex items-center gap-2">
        {settings && (
          <Button type="button" size="sm" variant="outline" onClick={() => run(settings)}>
            {settings.label}
          </Button>
        )}
        {(kept || (error && DICTATION_RESTART_ERRORS.has(error))) && (
          <Button type="button" size="sm" variant="outline" onClick={proceed}>
            {kept ? launcher.label : t('common.retry')}
          </Button>
        )}
        <Tooltip content={discard?.label}>
          <Button
            type="button"
            size="icon-sm"
            variant="ghost"
            aria-label={t('settings.voice.action.discard')}
            onClick={() => {
              run(discard)
              focusInput()
            }}>
            <X className="size-4" />
          </Button>
        </Tooltip>
      </div>
    </div>
  )
}
