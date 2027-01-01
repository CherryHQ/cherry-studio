import { Skeleton } from '@cherrystudio/ui'

type TranslateFn = (key: string, vars?: Record<string, unknown>) => string

export function GitHubListGhost({ t }: { readonly t: TranslateFn }) {
  return (
    <div role="status" aria-label={t('common.loading')} className="space-y-1">
      {Array.from({ length: 6 }, (_, index) => (
        <div key={index} aria-hidden className="flex items-start gap-2 px-3 py-2.5">
          <Skeleton className="size-3.5 rounded-full" />
          <div className="min-w-0 flex-1 space-y-2.5">
            <Skeleton className={index % 2 ? 'h-3 w-2/3' : 'h-3 w-5/6'} />
            <Skeleton className="h-2.5 w-2/5" />
          </div>
          <Skeleton className="mt-auto h-2.5 w-10" />
        </div>
      ))}
    </div>
  )
}
