import { BookOpen, CircleQuestionMark, FileArchive, MessageSquareText, Sparkles, Stethoscope } from 'lucide-react'
import { useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { DropdownMenuItem, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger } from '@cherrystudio/ui'
import AppLogo from '@renderer/assets/images/logo.png'
import { DoctorPopup } from '@renderer/components/doctor'
import { useMiniAppPopup } from '@renderer/hooks/useMiniAppPopup'
import { useOpenReleaseNotes } from '@renderer/hooks/useOpenReleaseNotes'
import { captureDiagnosticAiDiagnosis } from '@renderer/services/diagnosticAiSnapshot'

export function HelpMenu({
  onFeedbackClick,
  runAfterClose
}: {
  onFeedbackClick: () => void
  /** Runs the action once the whole account menu has closed and focus has settled. */
  runAfterClose: (action: () => void | Promise<void>, options?: { restoreFocus?: boolean }) => void
}) {
  const { t, i18n } = useTranslation()
  const [open, setOpen] = useState(false)
  const triggerRef = useRef<HTMLDivElement>(null)
  const { openSmartMiniApp } = useMiniAppPopup()
  const openReleaseNotes = useOpenReleaseNotes()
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

  return (
    <DropdownMenuSub open={open} onOpenChange={setOpen}>
      <DropdownMenuSubTrigger ref={triggerRef} aria-label={t('help.title')} className="h-8 min-h-8 gap-2 py-0">
        <CircleQuestionMark className="size-4 !text-muted-foreground" aria-hidden />
        <span className="min-w-0 flex-1 truncate text-left">{t('help.title')}</span>
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent
        sideOffset={8}
        className="w-52"
        onEscapeKeyDown={(event) => {
          if (!open) return
          event.preventDefault()
          setOpen(false)
          triggerRef.current?.focus()
        }}>
        <DropdownMenuItem onSelect={() => runAfterClose(openReleaseNotes, { restoreFocus: true })}>
          <Sparkles aria-hidden />
          {t('help.whats_new')}
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => runAfterClose(openDocs, { restoreFocus: true })}>
          <BookOpen aria-hidden />
          {t('help.guide')}
        </DropdownMenuItem>
        <DropdownMenuItem
          onSelect={() =>
            runAfterClose(async () => {
              const aiDiagnosis = captureDiagnosticAiDiagnosis({ scope: 'global' })
              await DoctorPopup.show({ initialPanel: 'report', ...(aiDiagnosis ? { aiDiagnosis } : {}) })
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
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  )
}
