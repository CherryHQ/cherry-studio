import { extensionsNavGuide } from '@renderer/components/extensions/extensionsNavGuide'
import type { SpotlightOnboardingGuide } from '@renderer/components/onboarding'
import { promptsNavGuide } from '@renderer/components/prompts/promptsNavGuide'

export const MAIN_WINDOW_ONBOARDING_GUIDES: readonly SpotlightOnboardingGuide[] = [
  extensionsNavGuide,
  promptsNavGuide,
  {
    id: 'agent-project-overview',
    seenKey: 'ui.agent.project_overview_guide_seen',
    targetSelector: '[data-onboarding-target="agent-project-overview"]',
    titleKey: 'agent.right_pane.project_guide.title',
    descriptionKey: 'agent.right_pane.project_guide.description',
    actionKey: 'agent.right_pane.project_guide.action',
    placement: { side: 'bottom', align: 'end', sideOffset: 12 }
  }
]
