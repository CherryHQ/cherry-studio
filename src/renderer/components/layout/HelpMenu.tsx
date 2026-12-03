import {
  BookOpen,
  ChevronRight,
  CircleQuestionMark,
  FileArchive,
  MessageSquareText,
  Sparkles,
  Stethoscope
} from 'lucide-react'
import { useRef } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@cherrystudio/ui'
import { loggerService } from '@logger'
import AppLogo from '@renderer/assets/images/logo.png'
import { DoctorPopup } from '@renderer/components/doctor'
import { useAccountSubmenu } from '@renderer/hooks/useAccountSubmenu'
import { useMiniAppPopup } from '@renderer/hooks/useMiniAppPopup'
import { useOpenReleaseNotes } from '@renderer/hooks/useOpenReleaseNotes'

const logger = loggerService.withContext('HelpMenu')

export function HelpMenu({
  onFeedbackClick,
  onRequestClose
}: {
  onFeedbackClick: () => void
  onRequestClose?: () => void
}) {
  const { t, i18n } = useTranslation()
  const { openSmartMiniApp } = useMiniAppPopup()
  const openReleaseNotes = useOpenReleaseNotes()
  const {
    open: menuOpen,
    onOpenChange: setMenuOpen,
    initialFocusRef: firstActionRef,
    triggerProps,
    contentProps
  } = useAccountSubmenu()
  const pendingActionRef = useRef<(() => void | Promise<void>) | null>(null)

  const runAfterClose = (action: () => void | Promise<void>) => {
    pendingActionRef.current = action
    setMenuOpen(false)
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

  const trigger = (
    <Button
      type="button"
      variant="ghost"
      aria-label={t('help.title')}
      size="sm"
      {...triggerProps}
      className="h-8 min-h-8 w-full justify-start gap-2 rounded-md bg-transparent px-2 py-0 text-[13px] leading-5 text-foreground">
      <CircleQuestionMark className="size-4 !text-muted-foreground" aria-hidden />
      <span className="min-w-0 flex-1 truncate text-left">{t('help.title')}</span>
      <ChevronRight className="size-4 !text-muted-foreground" aria-hidden />
    </Button>
  )

  return (
    <DropdownMenu modal={false} open={menuOpen} onOpenChange={setMenuOpen}>
      <DropdownMenuTrigger asChild>{trigger}</DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        side="right"
        sideOffset={8}
        className="w-52"
        {...contentProps}
        onCloseAutoFocus={(event) => {
          contentProps.onCloseAutoFocus(event)
          const action = pendingActionRef.current
          if (!action) return
          pendingActionRef.current = null
          event.preventDefault()
          void Promise.resolve()
            .then(() => {
              onRequestClose?.()
              return action()
            })
            .catch((error) => logger.error('Failed to run help menu action', error as Error))
        }}>
        <DropdownMenuItem ref={firstActionRef} onSelect={() => runAfterClose(openReleaseNotes)}>
          <Sparkles aria-hidden />
          {t('help.whats_new')}
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => runAfterClose(openDocs)}>
          <BookOpen aria-hidden />
          {t('help.guide')}
        </DropdownMenuItem>
        <DropdownMenuItem
          onSelect={() =>
            runAfterClose(async () => {
              await DoctorPopup.show({ initialPanel: 'report' })
            })
          }>
          <FileArchive aria-hidden />
          {t('settings.about.feedback.diagnostics.title')}
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => runAfterClose(onFeedbackClick)}>
          <MessageSquareText aria-hidden />
          {t('help.feedback')}
        </DropdownMenuItem>
        <DropdownMenuItem
          onSelect={() =>
            runAfterClose(async () => {
              await DoctorPopup.show({ initialPanel: 'checks' })
            })
          }>
          <Stethoscope aria-hidden />
          {t('settings.doctor.entry.title')}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
