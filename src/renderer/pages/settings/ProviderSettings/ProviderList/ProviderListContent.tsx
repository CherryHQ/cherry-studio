import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'

import { ReorderableList, ScrollArea } from '@cherrystudio/ui'
import {
  providerListClasses,
  providerListSortableItemStyle
} from '@renderer/pages/settings/ProviderSettings/primitives/ProviderSettingsPrimitives'
import type { Provider } from '@shared/data/types/provider'

import { restoreProviderStatusSlots } from './providerOrder'

export type ProviderListContentItemState = {
  dragging: boolean
}

interface ProviderListContentProps {
  providers: Provider[]
  visibleProviders: Provider[]
  scrollerRef?: (element: HTMLDivElement | null) => void
  onDragStateChange: (nextDragging: boolean) => void
  onReorder: (reorderedProviders: Provider[]) => void | Promise<void>
  onReorderError?: (error: unknown) => void
  renderItem: (provider: Provider, index: number, state: ProviderListContentItemState) => ReactNode
}

export default function ProviderListContent({
  providers,
  visibleProviders,
  scrollerRef,
  onDragStateChange,
  onReorder,
  onReorderError,
  renderItem
}: ProviderListContentProps) {
  const { t } = useTranslation()
  const hasResults = visibleProviders.length > 0

  return (
    <ScrollArea
      className="-mb-[3px] min-h-0 flex-1"
      viewportProps={{ ref: scrollerRef, className: providerListClasses.scrollViewport }}>
      <div className={providerListClasses.sectionStack}>
        {hasResults ? (
          <section className={providerListClasses.section}>
            {' '}
            <ReorderableList
              // Match the displayed status partition before translating visible indexes.
              // Crossing the boundary then leaves each status's relative order intact.
              items={[
                ...providers.filter((provider) => provider.isEnabled),
                ...providers.filter((provider) => !provider.isEnabled)
              ]}
              visibleItems={visibleProviders}
              getId={(provider) => provider.id}
              onDragStateChange={onDragStateChange}
              onReorder={(reordered) => {
                const next = restoreProviderStatusSlots(providers, reordered)
                if (next !== providers) return onReorder(next)
              }}
              onReorderError={onReorderError}
              itemStyle={providerListSortableItemStyle}
              className="w-full"
              gap="0.25rem"
              restrictions={{ scrollableAncestor: true }}
              renderItem={renderItem}
            />
          </section>
        ) : (
          <div className={providerListClasses.emptyState}>{t('common.no_results')}</div>
        )}
      </div>
    </ScrollArea>
  )
}
