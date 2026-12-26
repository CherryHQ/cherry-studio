import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Skeleton } from '@cherrystudio/ui'

export function DiffSkeleton({ split, path }: { split: boolean; path?: string | null }) {
  const { t } = useTranslation()
  const [visible, setVisible] = useState(false)
  useEffect(() => {
    const timer = setTimeout(() => setVisible(true), 150)
    return () => clearTimeout(timer)
  }, [])
  return (
    <div role="status" className="flex w-full divide-x divide-border-subtle">
      <span className="sr-only">
        <span>{t('agent.diff.loading')}</span> {path}
      </span>
      {visible &&
        (split ? ['left', 'right'] : ['unified']).map((side) => (
          <div key={side} aria-hidden="true" className="min-w-0 flex-1 py-2" data-testid="diff-skeleton">
            {['42%', '62%', '28%', '56%', '38%', '21%', '47%', '32%'].map((width) => (
              <div key={width} className="flex h-6 items-center gap-5 px-3">
                <Skeleton className="h-2.5 w-6 rounded-sm motion-reduce:animate-none" />
                <Skeleton className="h-2.5 rounded-sm motion-reduce:animate-none" style={{ width }} />
              </div>
            ))}
          </div>
        ))}
    </div>
  )
}
