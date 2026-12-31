import { Bot, ChevronRight, FileArchive, Github, Mail } from 'lucide-react'
import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemMedia,
  ItemTitle
} from '@cherrystudio/ui'
import { loggerService } from '@logger'
import { DoctorPopup } from '@renderer/components/doctor'
import { ipcApi } from '@renderer/ipc'
import { captureDiagnosticAiDiagnosis } from '@renderer/services/diagnosticAiSnapshot'
import { openRoute } from '@renderer/services/mainWindowNavigation'
import { runWithCherryAssistant } from '@renderer/services/runWithCherryAssistant'
import { toastInlineError } from '@renderer/services/toast'
import { openExternalWebsite } from '@renderer/services/website'

export const FEEDBACK_GITHUB_URL = 'https://github.com/CherryHQ/cherry-studio/issues/new/choose'
const FEEDBACK_EMAIL = 'support@cherry-ai.com'

const logger = loggerService.withContext('FeedbackDialog')

export function getFeedbackAgentRoute(sessionId: string): string {
  return `/app/agents?intent=feedback&sessionId=${encodeURIComponent(sessionId)}`
}

interface FeedbackDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  settingsLayout?: boolean
}

interface FeedbackOptionProps {
  description: string
  icon: ReactNode
  title: string
  onSelect: () => void | Promise<void>
}

function FeedbackOption({ description, icon, title, onSelect }: FeedbackOptionProps) {
  return (
    <Item asChild size="sm" variant="outline" className="w-full cursor-pointer rounded-xl hover:bg-accent/50">
      <button type="button" onClick={() => void onSelect()}>
        <ItemMedia
          variant="icon"
          className="border-primary/20 bg-primary/10 text-primary [&_.lucide:not(.lucide-custom)]:text-current!">
          {icon}
        </ItemMedia>
        <ItemContent className="min-w-0 text-left">
          <ItemTitle>{title}</ItemTitle>
          <ItemDescription className="line-clamp-none">{description}</ItemDescription>
        </ItemContent>
        <ItemActions>
          <ChevronRight className="size-4 text-muted-foreground" />
        </ItemActions>
      </button>
    </Item>
  )
}

export function FeedbackDialog({ open, onOpenChange, settingsLayout }: FeedbackDialogProps) {
  const { t } = useTranslation()

  const selectOption = (action: () => void | Promise<void>) => {
    onOpenChange(false)
    window.setTimeout(() => {
      void Promise.resolve()
        .then(action)
        .catch((error) => logger.error('Failed to run deferred feedback action', error as Error))
    }, 0)
  }

  const openAgentFeedback = async () => {
    try {
      await runWithCherryAssistant(async () => {
        const { sessionId } = await ipcApi.request('ai.agent.feedback_session.create')
        openRoute(getFeedbackAgentRoute(sessionId))
      })
    } catch (error) {
      logger.error('Failed to create the feedback session', error as Error)
      toastInlineError(t('settings.about.feedback.agent_error'))
    }
  }

  const openGitHubIssue = async () => {
    try {
      await openExternalWebsite(FEEDBACK_GITHUB_URL)
    } catch (error) {
      logger.error('Failed to open GitHub issue chooser', error as Error)
      toastInlineError(t('settings.about.feedback.github.error'))
    }
  }

  const openEmailFeedback = async () => {
    const { version } = await ipcApi.request('app.get_info')
    const platform = window.electron.process.platform
    const url = `mailto:${FEEDBACK_EMAIL}?subject=Cherry Studio Feedback&body=%0A%0AVersion: ${version} | Platform: ${platform}`
    await openExternalWebsite(url)
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        size="lg"
        aria-describedby={undefined}
        className="max-h-[calc(100dvh-2rem)] grid-rows-[auto_minmax(0,1fr)]">
        <DialogHeader>
          <DialogTitle>{t('settings.about.feedback.dialog.title')}</DialogTitle>
        </DialogHeader>

        <ItemGroup className="min-h-0 gap-3 overflow-y-auto px-2">
          <FeedbackOption
            icon={<FileArchive className="size-5" />}
            title={t('settings.about.feedback.diagnostics.title')}
            description={t('settings.about.feedback.diagnostics.description')}
            onSelect={() =>
              selectOption(async () => {
                const aiDiagnosis = captureDiagnosticAiDiagnosis({ scope: 'global' })
                await DoctorPopup.show({
                  initialPanel: 'report',
                  ...(aiDiagnosis ? { aiDiagnosis } : {}),
                  ...(settingsLayout && { settingsLayout })
                })
              })
            }
          />
          <FeedbackOption
            icon={<Bot className="size-5" />}
            title={t('settings.about.feedback.agent.title')}
            description={t('settings.about.feedback.agent.description')}
            onSelect={() => selectOption(openAgentFeedback)}
          />
          <FeedbackOption
            icon={<Github className="size-5" />}
            title={t('settings.about.feedback.github.title')}
            description={t('settings.about.feedback.github.description')}
            onSelect={() => selectOption(openGitHubIssue)}
          />
          <FeedbackOption
            icon={<Mail className="size-5" />}
            title={t('settings.about.contact.title')}
            description={FEEDBACK_EMAIL}
            onSelect={() => selectOption(openEmailFeedback)}
          />
        </ItemGroup>
      </DialogContent>
    </Dialog>
  )
}

export default FeedbackDialog
