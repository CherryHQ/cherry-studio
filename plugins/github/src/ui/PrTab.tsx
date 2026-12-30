import { Activity, Boxes, FileCode2, LayoutPanelTop, MessagesSquare, ListChecks } from 'lucide-react'
import type { ReactNode } from 'react'

import { TabsTrigger } from '@cherrystudio/ui'

const icons = {
  overview: LayoutPanelTop,
  activity: Activity,
  reviews: MessagesSquare,
  checks: ListChecks,
  files: FileCode2,
  artifacts: Boxes
}

export function PrTab({
  value,
  label,
  children
}: {
  value: keyof typeof icons | 'code'
  label: string
  children?: ReactNode
}) {
  const Icon = icons[value === 'code' ? 'files' : value]
  return (
    <TabsTrigger
      value={value}
      title={label}
      className="gap-1 px-2 text-xs @max-[24rem]/review:px-1.5 @min-[42rem]/review:px-3">
      <Icon className="size-3.5 @min-[24rem]/review:hidden" />
      <span className="@max-[24rem]/review:sr-only">{label}</span>
      {children}
    </TabsTrigger>
  )
}
