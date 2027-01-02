import { dataApiService } from '@data/DataApiService'
import type {
  GuideEligibilityResult,
  SpotlightGuidePlacement,
  SpotlightOnboardingGuide
} from '@renderer/components/onboarding'
import { openSettingsTab } from '@renderer/services/mainWindowNavigation'
import { isMac } from '@renderer/utils/platform'

export function hasPersistedPromptsForNavGuide(prompts: readonly unknown[]): boolean {
  return prompts.length > 0
}

export async function checkPromptsNavGuideEligibility(): Promise<GuideEligibilityResult> {
  try {
    const prompts = await dataApiService.get('/prompts')
    if (!Array.isArray(prompts)) return 'retry'
    return hasPersistedPromptsForNavGuide(prompts) ? 'eligible' : 'ineligible'
  } catch {
    return 'retry'
  }
}

export function getPromptsNavGuidePlacement(
  target: HTMLElement,
  isMacPlatform: boolean = isMac
): SpotlightGuidePlacement {
  if (target.getAttribute('data-navigation-account') === 'tabs') {
    return {
      side: 'bottom',
      align: isMacPlatform ? 'end' : 'start',
      sideOffset: 12,
      cutoutPadding: 4,
      cutoutRadiusClassName: 'rounded-full'
    }
  }
  return {
    side: 'top',
    align: 'start',
    sideOffset: 12,
    cutoutPadding: 4,
    cutoutRadiusClassName: 'rounded-full'
  }
}

/**
 * One-time Spotlight coachmark guiding upgraded users with existing prompts to
 * Settings -> Tools -> Prompts from the main window account/settings trigger.
 */
export const promptsNavGuide: SpotlightOnboardingGuide = {
  id: 'prompts-nav',
  priority: -1,
  seenKey: 'ui.prompts.nav_guide_seen',
  targetSelector: '[data-onboarding-target="prompts-nav"]',
  checkEligibility: checkPromptsNavGuideEligibility,
  titleKey: 'prompts.nav_guide.title',
  descriptionKey: 'prompts.nav_guide.description',
  actionKey: 'prompts.nav_guide.action',
  onAction: () => openSettingsTab('/settings/prompts'),
  placement: (target) => getPromptsNavGuidePlacement(target),
  cutoutTestId: 'prompts-nav-guide-cutout'
}
