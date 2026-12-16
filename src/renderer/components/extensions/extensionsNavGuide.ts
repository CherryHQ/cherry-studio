import { dataApiService } from '@data/DataApiService'
import { preferenceService } from '@data/PreferenceService'
import type { GuideEligibilityResult, SpotlightOnboardingGuide } from '@renderer/components/onboarding'
import { ipcApi } from '@renderer/ipc'
import type { McpServer } from '@shared/data/types/mcpServer'
import type { PluginCatalogItem } from '@shared/ipc/schemas/plugin'
import { isBuiltinMcpServerName } from '@shared/utils/mcp'

export interface ExtensionsNavGuideEligibilityInput {
  mcpServers: readonly Pick<McpServer, 'name' | 'installSource'>[]
  skills: readonly { source: string }[]
  plugins: readonly Pick<PluginCatalogItem, 'builtin' | 'installState'>[]
  skillSources: readonly unknown[]
}

function isUserInstalledMcpServer({ name, installSource }: Pick<McpServer, 'name' | 'installSource'>): boolean {
  // Only legacy rows without a known source need a name check. User servers can share preset names.
  if (!installSource || installSource === 'unknown') return !isBuiltinMcpServerName(name)
  return installSource !== 'builtin'
}

/**
 * Returns true when persisted user state shows existing non-builtin extensions
 * (MCP servers, skills, external plugins, or custom subscription sources),
 * distinguishing upgraded users from fresh installs.
 */
export function hasPersistedExtensionsForNavGuide({
  mcpServers,
  skills,
  plugins,
  skillSources
}: ExtensionsNavGuideEligibilityInput): boolean {
  if (mcpServers.some(isUserInstalledMcpServer)) return true
  if (skills.some((skill) => skill.source !== 'builtin')) return true
  if (plugins.some((plugin) => !plugin.builtin && plugin.installState !== 'uninstalled')) return true
  return skillSources.length > 0
}

export async function checkExtensionsNavGuideEligibility(): Promise<GuideEligibilityResult> {
  const [mcpResult, skillsResult, pluginsResult, sourcesResult] = await Promise.allSettled([
    dataApiService.get('/mcp-servers'),
    dataApiService.get('/skills'),
    ipcApi.request('plugin.catalog'),
    preferenceService.get('ui.marketplace.skill_sources')
  ])

  const allFulfilled =
    mcpResult.status === 'fulfilled' &&
    skillsResult.status === 'fulfilled' &&
    pluginsResult.status === 'fulfilled' &&
    sourcesResult.status === 'fulfilled'

  const isUpgradedUser = hasPersistedExtensionsForNavGuide({
    mcpServers: mcpResult.status === 'fulfilled' ? (mcpResult.value?.items ?? []) : [],
    skills: skillsResult.status === 'fulfilled' && Array.isArray(skillsResult.value) ? skillsResult.value : [],
    plugins: pluginsResult.status === 'fulfilled' && Array.isArray(pluginsResult.value) ? pluginsResult.value : [],
    skillSources: sourcesResult.status === 'fulfilled' && Array.isArray(sourcesResult.value) ? sourcesResult.value : []
  })

  if (isUpgradedUser) return 'eligible'
  return allFulfilled ? 'ineligible' : 'retry'
}

/**
 * One-time Spotlight coachmark definition introducing upgraded users to the
 * Extensions entry in the primary sidebar shortcut list.
 */
export const extensionsNavGuide: SpotlightOnboardingGuide = {
  id: 'extensions-nav',
  seenKey: 'ui.extensions.nav_guide_seen',
  targetSelector: '[data-ui~="sidebar.extensions"]',
  checkEligibility: checkExtensionsNavGuideEligibility,
  titleKey: 'extensions.nav_guide.title',
  descriptionKey: 'extensions.nav_guide.description',
  actionKey: 'extensions.nav_guide.action',
  placement: {
    side: 'bottom',
    align: 'start',
    sideOffset: 12,
    cutoutPadding: 4,
    cutoutRadiusClassName: 'rounded-full'
  },
  cutoutTestId: 'extensions-nav-guide-cutout'
}
