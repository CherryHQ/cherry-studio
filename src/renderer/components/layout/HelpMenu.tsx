import { BookOpen, CircleQuestionMark, FileArchive, MessageSquareText, Sparkles, Stethoscope } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import {
  DropdownMenuItem,
  DropdownMenuPortal,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger
} from '@cherrystudio/ui'
import { loggerService } from '@logger'
import AppLogo from '@renderer/assets/images/logo.png'
import { DoctorPopup } from '@renderer/components/doctor'
import { useMiniAppPopup } from '@renderer/hooks/useMiniAppPopup'
import { useOpenReleaseNotes } from '@renderer/hooks/useOpenReleaseNotes'

const logger = loggerService.withContext('HelpMenu')

/**
 * Help submenu of the account menu (Refs #25724). Must be used inside a
 * DropdownMenu. Actions open popups, so they run on the next tick, after the
 * menu has closed and returned focus.
 */
export function HelpMenu({
  onFeedbackClick,
  onRequestClose,
  scheduleAfterClose
}: {
  onFeedbackClick: () => void
  onRequestClose?: () => void
  /**
   * Hands the action to the owner of the menu, which runs it from the menu content's onCloseAutoFocus,
   * after the exit animation and focus restore. Without it the action runs on the next tick.
   */
  scheduleAfterClose?: (action: () => void | Promise<void>) => void
}) {
  const { t, i18n } = useTranslation()
  const { openSmartMiniApp } = useMiniAppPopup()
  const openReleaseNotes = useOpenReleaseNotes()

  const runAfterClose = (action: () => void | Promise<void>) => {
    if (scheduleAfterClose) {
      scheduleAfterClose(action)
      return
    }
    onRequestClose?.()
    setTimeout(() => {
      void Promise.resolve()
        .then(() => action())
        .catch((error) => logger.error('Failed to run help menu action', error as Error))
    }, 0)
  }

  const openDocs = () => {
    const language = i18n.resolvedLanguage ?? i18n.language
    const url =
      language === 'zh-CN' || language === 'zh-TW' ? 'https://cherryai.com.cn/docs' : 'https://cherryai.com/docs'
    openSmartMiniApp({
      appId: 'cherrystudio-guide',
      name: t('help.guide'),
      url,
      logo: AppLogo
    })
  }

  const itemClassName = 'gap-2 [&_svg]:text-muted-foreground'

  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger aria-label={t('help.title')} className="gap-2">
        <CircleQuestionMark className="!text-muted-foreground size-4" aria-hidden />
        <span className="min-w-0 flex-1 truncate text-left">{t('help.title')}</span>
      </DropdownMenuSubTrigger>
      <DropdownMenuPortal>
        <DropdownMenuSubContent className="w-52">
          <DropdownMenuItem className={itemClassName} onSelect={() => runAfterClose(openReleaseNotes)}>
            <Sparkles size={16} aria-hidden />
            <span>{t('help.whats_new')}</span>
          </DropdownMenuItem>
          <DropdownMenuItem className={itemClassName} onSelect={() => runAfterClose(openDocs)}>
            <BookOpen size={16} aria-hidden />
            <span>{t('help.guide')}</span>
          </DropdownMenuItem>
          <DropdownMenuItem
            className={itemClassName}
            onSelect={() => runAfterClose(() => void DoctorPopup.show({ initialPanel: 'report' }))}>
            <FileArchive size={16} aria-hidden />
            <span>{t('settings.about.feedback.diagnostics.title')}</span>
          </DropdownMenuItem>
          <DropdownMenuItem className={itemClassName} onSelect={() => runAfterClose(onFeedbackClick)}>
            <MessageSquareText size={16} aria-hidden />
            <span>{t('help.feedback')}</span>
          </DropdownMenuItem>
          <DropdownMenuItem
            className={itemClassName}
            onSelect={() => runAfterClose(() => void DoctorPopup.show({ initialPanel: 'checks' }))}>
            <Stethoscope size={16} aria-hidden />
            <span>{t('settings.doctor.entry.title')}</span>
          </DropdownMenuItem>
        </DropdownMenuSubContent>
      </DropdownMenuPortal>
    </DropdownMenuSub>
  )
}
