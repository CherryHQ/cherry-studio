import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'

import { ScrollArea } from '@cherrystudio/ui'
import {
  RightPanel,
  type RightPanelCapability,
  type RightPanelComponentProps,
  RightPanelProvider,
  RightPanelViewport
} from '@renderer/components/chat/panes/Shell'
import ConversationShell from '@renderer/components/chat/shell/ConversationShell'
import type { WorkCardData } from '@shared/data/api/schemas/personalAssistant'

import { WorkContent } from './WorkCard'
import { WorkModelPanel } from './WorkModelPanel'
import { WorkProcess } from './WorkProcess'

type Details = {
  workRef?: string
  work?: WorkCardData
  workspaceLabel?: string
  loading?: boolean
  artifactScope?: string
  onContinue?: (work: WorkCardData) => void
}

type Scope = Details & { title: string }

function WorkDetails({ scope }: RightPanelComponentProps<Scope>) {
  const { t } = useTranslation()
  const { work, workspaceLabel, artifactScope, loading, onContinue } = scope
  if (!work) {
    return (
      <p role="status" className="p-4 text-sm text-muted-foreground">
        {t(loading ? 'common.loading' : 'personal_assistant.work.unavailable')}
      </p>
    )
  }
  const available = work.blocker !== 'unavailable'
  return (
    <ScrollArea
      key={JSON.stringify([artifactScope, work.workspaceId, work.workRef, work.revision])}
      className="h-full min-w-0"
      contentProps={{ className: 'flex flex-col gap-3 p-4' }}>
      <div className="space-y-1">
        <h2 dir="auto" className="text-sm font-medium [overflow-wrap:anywhere]">
          {work.title || t('personal_assistant.work.placeholder')}
        </h2>
        <div className="flex flex-wrap items-baseline gap-x-2 text-xs text-muted-foreground">
          <span className="select-text font-mono [overflow-wrap:anywhere]">#{work.workRef}</span>
          <span>{t('personal_assistant.work.revision', { revision: work.revision })}</span>
        </div>
      </div>
      <WorkContent work={work} workspaceLabel={workspaceLabel} artifactScope={artifactScope} onContinue={onContinue}>
        {available && <WorkProcess work={work} workspaceId={artifactScope} />}
      </WorkContent>
      {available && <WorkModelPanel work={work} workspaceId={artifactScope} />}
    </ScrollArea>
  )
}

const panels: RightPanelCapability<Scope>[] = [
  {
    component: WorkDetails,
    resolve: ({ title, workRef }) => ({
      id: 'work-details',
      instanceKey: 'work-details',
      canMaximize: true,
      title,
      readiness: workRef ? 'ready' : 'pending',
      whenHidden: 'close'
    })
  }
]

export function WorkDetailsPanel({
  children,
  topBar,
  onClose,
  ...details
}: Details & { children: ReactNode; topBar?: ReactNode; onClose: () => void }) {
  const { t } = useTranslation()
  const title = t('personal_assistant.work.details')
  return (
    <RightPanelProvider
      capabilities={panels}
      scope={{ ...details, title }}
      defaultOpen={!!details.workRef}
      onOpenChange={(open) => {
        if (!open) onClose()
      }}>
      <ConversationShell
        hideLeftPane
        topBar={topBar}
        center={children}
        rightPane={
          <RightPanelViewport>
            <aside aria-label={details.work?.title || title} className="h-full">
              <RightPanel />
            </aside>
          </RightPanelViewport>
        }
      />
    </RightPanelProvider>
  )
}
