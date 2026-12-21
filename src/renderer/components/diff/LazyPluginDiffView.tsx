import { lazy, Suspense } from 'react'

import type { PluginDiffViewProps } from '@cherrystudio/plugin-sdk/ui'

const StyledDiffViewLazy = lazy(() => import('./StyledDiffView').then((mod) => ({ default: mod.StyledDiffView })))

export function LazyPluginDiffView(props: PluginDiffViewProps<unknown>) {
  return (
    <Suspense fallback={null}>
      <StyledDiffViewLazy {...props} />
    </Suspense>
  )
}
