import { FlaskConical, HeartPulse, SlidersHorizontal } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Badge, Button, PageHeader } from '@cherrystudio/ui'
import { workspaceContentHeaderClassName, workspaceToolClassName } from '@renderer/components/workspaceLayoutStyles'
import type { KnowledgeBase } from '@shared/data/types/knowledge'

import { statusBadgeClassNames } from './statusStyles'

interface DetailHeaderProps {
  base: KnowledgeBase
  onOpenRagConfig: () => void
  onOpenRecallTest: () => void
  onOpenHealth?: () => void
  onRebuild: () => void
}

const DetailHeader = ({ base, onOpenRagConfig, onOpenRecallTest, onOpenHealth, onRebuild }: DetailHeaderProps) => {
  const { t } = useTranslation()

  const statusLabelKey = `knowledge.status.${base.status}` as const
  const statusLabel = t(statusLabelKey)

  return (
    <PageHeader
      title={base.name}
      className={workspaceContentHeaderClassName}
      action={
        base.status === 'failed' ? (
          <Button
            type="button"
            variant="ghost"
            onClick={onRebuild}
            aria-label={`${statusLabel}, ${t('knowledge.restore.action')}`}
            title={t('knowledge.restore.action')}
            className="h-auto min-h-0 shrink-0 cursor-pointer rounded-full p-0 shadow-none transition-opacity hover:bg-transparent hover:opacity-80">
            <Badge variant="outline" className={statusBadgeClassNames[base.status]}>
              {statusLabel}
            </Badge>
          </Button>
        ) : (
          <div className="flex shrink-0 items-center gap-1">
            <Button type="button" variant="ghost" className={workspaceToolClassName} onClick={onOpenRecallTest}>
              <FlaskConical size={14} />
              {t('knowledge.tabs.recall_test')}
            </Button>
            {onOpenHealth ? (
              <Button type="button" variant="ghost" className={workspaceToolClassName} onClick={onOpenHealth}>
                <HeartPulse size={14} />
                {t('knowledge.tabs.health')}
              </Button>
            ) : null}
            <Button
              type="button"
              variant="ghost"
              size="icon-navbar"
              aria-label={t('knowledge.tabs.rag_config')}
              className={workspaceToolClassName}
              onClick={onOpenRagConfig}>
              <SlidersHorizontal />
            </Button>
          </div>
        )
      }
    />
  )
}

export default DetailHeader
