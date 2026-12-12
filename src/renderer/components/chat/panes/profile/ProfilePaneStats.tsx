import { formatCompactNumber } from '@renderer/utils/number'

/** The three usage tiles at the top of the Activity tab. */
export function ProfileStatTiles({ stats }: { stats: readonly { label: string; value: number }[] }) {
  return (
    <dl className="grid grid-cols-3 gap-1.5">
      {stats.map((stat) => (
        <div
          key={stat.label}
          className="flex flex-col-reverse items-center gap-0.5 rounded-xl border border-border-subtle py-2.5">
          <dt className="text-[11px] text-muted-foreground">{stat.label}</dt>
          <dd className="font-semibold text-base text-foreground tabular-nums leading-tight">
            {formatCompactNumber(stat.value)}
          </dd>
        </div>
      ))}
    </dl>
  )
}
