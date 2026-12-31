import type { SettingsSearchSection } from './types'

/**
 * Cross-surface entries pointing Settings Search queries for Extensions, Plugins,
 * Skills, and MCP directly to the unified Extensions Center under `/app/marketplace`.
 * Kept separate from `settingsSearchSections` so the settings sidebar index stays 1:1
 * with `settingsMenu`.
 */
export const extensionsSearchSections: readonly SettingsSearchSection[] = [
  {
    route: '/app/marketplace',
    sectionTitleKey: 'extensions.title',
    entries: [
      {
        anchorId: 'extensions-discover',
        titleKey: 'extensions.get_extensions',
        route: '/app/marketplace',
        aliases: ['extensions', 'marketplace', 'discover', '扩展', '扩展中心', '市场', '发现']
      },
      {
        anchorId: 'extensions-plugins',
        titleKey: 'settings.plugins.title',
        route: '/app/marketplace/plugins',
        aliases: ['plugins', 'plugin', 'dxt', 'mcpb', '插件', '扩展包']
      },
      {
        anchorId: 'extensions-skills',
        titleKey: 'settings.skills.title',
        descriptionKey: 'settings.skills.description',
        route: '/app/marketplace/skills',
        aliases: ['skills', 'skill', 'SKILL.md', 'clawhub', 'skills.sh', '技能']
      },
      {
        anchorId: 'extensions-mcp',
        titleKey: 'agent.settings.toolsMcp.mcp.tab',
        descriptionKey: 'settings.mcp.subtitle',
        route: '/app/marketplace/mcp',
        aliases: ['mcp', 'mcp server', 'model context protocol', 'stdio', 'sse', 'MCP 服务器']
      },
      {
        anchorId: 'extensions-sources',
        titleKey: 'extensions.nav.sources',
        descriptionKey: 'extensions.sources.description',
        route: '/app/marketplace/sources',
        aliases: ['sources', 'marketplace source', 'subscription', '市场源', '来源', '订阅源', '扫描']
      }
    ]
  }
]
