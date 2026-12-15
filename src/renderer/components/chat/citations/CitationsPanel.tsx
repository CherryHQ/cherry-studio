import React, { useCallback } from 'react'
import { useTranslation } from 'react-i18next'

import { PageSidePanel, ScrollArea } from '@cherrystudio/ui'
import { useMessagePlatformActions } from '@renderer/components/chat/messages/hooks/useMessagePlatformActions'
import { ipcApi } from '@renderer/ipc'
import type { Citation } from '@renderer/types/message'

import type { CitationPanelActions } from './common'
import { useCitationPreviewSession } from './hooks/useCitationPreview'
import { KnowledgeCitationCard } from './KnowledgeCitation'
import { WebCitationCard } from './WebCitation'

interface Props {
  openBrowserUrl?: CitationPanelActions['openBrowserUrl']
  open: boolean
  onClose: () => void
  citations: Citation[]
}

interface CitationsPanelContentProps {
  citations: Citation[]
  actions?: CitationPanelActions
}

export const CitationsPanelContent: React.FC<CitationsPanelContentProps> = ({ citations, actions }) => {
  const previewSession = useCitationPreviewSession()

  return (
    <ScrollArea className="min-h-0 flex-1">
      {citations.map((citation) => (
        <div
          key={`${citation.number}-${citation.url || citation.title}`}
          className="border-b-[0.5px] border-border last:border-b-0">
          {citation.type === 'websearch' ? (
            <div className="max-w-[min(400px,60vw)] px-3">
              <WebCitationCard citation={citation} previewSession={previewSession} actions={actions} />
            </div>
          ) : (
            // knowledge and memory citations share the document card
            <div className="max-w-150 px-3">
              <KnowledgeCitationCard citation={citation} actions={actions} />
            </div>
          )}
        </div>
      ))}
    </ScrollArea>
  )
}

const CitationsPanel = ({ open, onClose, citations, openBrowserUrl }: Props) => {
  const { t } = useTranslation()
  const openPath = useCallback((path: string) => ipcApi.request('system.shell.open_path', path), [])
  const { copyText, notifyError } = useMessagePlatformActions()

  return (
    <PageSidePanel
      open={open}
      onClose={onClose}
      header={<span className="text-sm font-medium">{t('message.citations')}</span>}
      closeLabel={t('common.close')}
      bodyClassName="flex h-full min-h-0 flex-col space-y-0 overflow-hidden p-0 pb-2">
      <CitationsPanelContent citations={citations} actions={{ openPath, openBrowserUrl, copyText, notifyError }} />
    </PageSidePanel>
  )
}

export default CitationsPanel
