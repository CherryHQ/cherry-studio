import { lazy, Suspense } from 'react'
import { useTranslation } from 'react-i18next'

import { LoadingState } from '@renderer/components/chat/primitives'

import type { DiffReviewPanelProps } from './DiffReviewPanel'

const DiffReviewPanel = lazy(() => import('./DiffReviewPanel'))

export type { DiffReviewPanelProps, DiffReviewTargetRequest } from './DiffReviewPanel'

export function LazyDiffReviewPanel(props: DiffReviewPanelProps) {
  const { t } = useTranslation()

  return (
    <Suspense
      fallback={
        <div className="flex h-full min-h-0 flex-1 items-center justify-center">
          <LoadingState label={t('agent.diff.loading')} />
        </div>
      }>
      <DiffReviewPanel {...props} />
    </Suspense>
  )
}
