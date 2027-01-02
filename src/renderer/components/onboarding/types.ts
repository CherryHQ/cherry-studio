import type { ComponentProps } from 'react'

import type { PopoverContent } from '@cherrystudio/ui'
import type { RendererPersistCacheSchema } from '@shared/data/cache/cacheSchemas'

export type BooleanPersistCacheKey = {
  [K in keyof RendererPersistCacheSchema]: [RendererPersistCacheSchema[K]] extends [boolean] ? K : never
}[keyof RendererPersistCacheSchema]

export type GuideEligibilityResult = 'eligible' | 'ineligible' | 'retry'

export interface SpotlightGuidePlacement {
  side?: ComponentProps<typeof PopoverContent>['side']
  align?: ComponentProps<typeof PopoverContent>['align']
  sideOffset?: number
  cutoutPadding?: number
  cutoutRadiusClassName?: string
}

export type SpotlightGuidePlacementResolver =
  | SpotlightGuidePlacement
  | ((target: HTMLElement) => SpotlightGuidePlacement)

export interface SpotlightOnboardingGuide {
  id: string
  priority?: number
  seenKey: BooleanPersistCacheKey
  targetSelector: string
  checkEligibility?: () => Promise<GuideEligibilityResult>
  titleKey: string
  descriptionKey: string
  actionKey: string
  onAction?: () => void
  placement?: SpotlightGuidePlacementResolver
  cutoutTestId?: string
}
