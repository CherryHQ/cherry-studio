import { describe, expect, it } from 'vitest'

import {
  isPluginManagedSkill,
  isStandaloneSkillWrapperId,
  isStandaloneSkillWrapperPlugin,
  isTruePlugin,
  resolveEffectiveSkillSource
} from '../pluginClassification'

describe('pluginClassification', () => {
  it('detects deterministic standalone single-skill wrapper IDs and catalog entries', () => {
    expect(isStandaloneSkillWrapperId('cherryin-writer-1a2b3c4d')).toBe(true)
    expect(isStandaloneSkillWrapperId('sub-feed-skill-deadbeef')).toBe(true)
    expect(isStandaloneSkillWrapperId('skill-zip-archive-01234567')).toBe(true)
    expect(isStandaloneSkillWrapperId('skill-local-dir-89abcdef')).toBe(true)
    expect(isStandaloneSkillWrapperId('skill-system-helper-a1b2c3d4')).toBe(true)
    expect(isStandaloneSkillWrapperId('acme-tools')).toBe(false)
    expect(isStandaloneSkillWrapperId('skill-collection')).toBe(false)

    expect(
      isStandaloneSkillWrapperPlugin({
        id: 'cherryin-writer-1a2b3c4d',
        builtin: false,
        manifestSource: 'SKILL.md',
        skills: [{ id: 's1', name: 'writer', relativeDir: '.' }],
        mcpServers: []
      })
    ).toBe(true)

    expect(
      isTruePlugin({
        id: 'cherryin-writer-1a2b3c4d',
        builtin: false,
        manifestSource: 'SKILL.md',
        skills: [{ id: 's1', name: 'writer', relativeDir: '.' }],
        mcpServers: []
      })
    ).toBe(false)
  })

  it('keeps builtin, plugin.json, manifest.json, and multi-skill collections as true plugins', () => {
    expect(
      isTruePlugin({
        id: 'builtin-helper',
        builtin: true,
        skills: [{ id: 's1', name: 'Builtin', relativeDir: 'skills/s1' }],
        mcpServers: []
      })
    ).toBe(true)

    expect(
      isTruePlugin({
        id: 'skill-collection',
        builtin: false,
        manifestSource: 'skills-collection',
        skills: [{ id: 'pack-a', name: 'Pack A', relativeDir: 'skills/a' }],
        mcpServers: []
      })
    ).toBe(true)

    expect(
      isTruePlugin({
        id: 'cherryin-pack-1a2b3c4d',
        builtin: false,
        manifestSource: 'skills-collection',
        skills: [
          { id: 's1', name: 'One', relativeDir: 'skills/1' },
          { id: 's2', name: 'Two', relativeDir: 'skills/2' }
        ],
        mcpServers: []
      })
    ).toBe(true)

    expect(
      isTruePlugin({
        id: 'standalone-dxt',
        builtin: false,
        manifestSource: 'manifest.json',
        skills: [],
        mcpServers: [{ key: 'default', name: 'DXT Server', type: 'stdio', sourceFile: 'manifest.json' }]
      })
    ).toBe(true)

    expect(
      isTruePlugin({
        id: 'acme-plugin',
        builtin: false,
        manifestSource: 'plugin.json',
        skills: [{ id: 's1', name: 'S1', relativeDir: 'skills/s1' }],
        mcpServers: []
      })
    ).toBe(true)
  })

  it('distinguishes plugin-managed skills from standalone skill wrappers', () => {
    const truePluginIds = new Set(['acme-tools', 'cherryin-pack-1a2b3c4d'])
    const standaloneWrapperIds = new Set(['cherryin-solo-1a2b3c4d', 'sub-item-01234567'])

    expect(isPluginManagedSkill({ source: 'plugin', sourcePluginId: 'acme-tools' }, truePluginIds)).toBe(true)
    expect(isPluginManagedSkill({ source: 'plugin', sourcePluginId: 'cherryin-pack-1a2b3c4d' }, truePluginIds)).toBe(
      true
    )
    expect(isPluginManagedSkill({ source: 'plugin', sourcePluginId: 'cherryin-solo-1a2b3c4d' }, truePluginIds)).toBe(
      false
    )
    expect(
      isPluginManagedSkill({ source: 'plugin', sourcePluginId: 'sub-item-01234567' }, { standaloneWrapperIds })
    ).toBe(false)
    expect(
      isPluginManagedSkill({ source: 'plugin', sourcePluginId: 'cherryin-pack-1a2b3c4d' }, { standaloneWrapperIds })
    ).toBe(true)
    expect(isPluginManagedSkill({ source: 'plugin', sourcePluginId: 'sub-item-01234567' })).toBe(true)
    expect(isPluginManagedSkill({ source: 'marketplace', sourcePluginId: null })).toBe(false)
  })

  it.each([
    'skill-system-mcv-plugin-deadbeef',
    'cherryin-pack-deadbeef',
    'sub-pack-deadbeef',
    'skill-local-pack-deadbeef',
    'skill-zip-pack-deadbeef',
    'skill-pack-deadbeef'
  ])('keeps plugin ownership for %s despite its wrapper-shaped ID', (id) => {
    const skill = { source: 'plugin' as const, sourcePluginId: id, sourceUrl: null, namespace: id }
    expect(resolveEffectiveSkillSource(skill, { truePluginIds: new Set([id]) })).toBe('plugin')
    // While loading or after a wrapper expands, neither set may contain the ID.
    const context = { standaloneWrapperIds: new Set<string>() }
    expect(resolveEffectiveSkillSource(skill, context)).toBe('plugin')
    expect(isPluginManagedSkill(skill, context)).toBe(true)
  })

  it.each([
    ['skill-system-large-skill-1a2b3c4d', 'codex', 'system'],
    ['skill-system-dir-deadbeef', 'skill-system-dir-deadbeef', 'local'],
    ['skill-local-dir-deadbeef', 'skill-local-dir-deadbeef', 'local'],
    ['skill-zip-dir-deadbeef', undefined, 'local'],
    ['cherryin-writer-deadbeef', undefined, 'marketplace'],
    ['sub-writer-deadbeef', undefined, 'marketplace'],
    ['skill-writer-deadbeef', undefined, 'marketplace']
  ] as const)('preserves the installed source of confirmed wrapper %s', (id, namespace, expected) => {
    const skill = { source: 'plugin' as const, sourcePluginId: id, sourceUrl: null, namespace: namespace ?? id }
    const context = {
      standaloneWrapperIds: new Set([id]),
      localStandaloneWrapperIds: new Set(namespace ? [id] : [])
    }
    expect(resolveEffectiveSkillSource(skill, context)).toBe(expected)
    expect(isPluginManagedSkill(skill, context)).toBe(false)
  })

  it.each([
    ['skill-system-design-20261222', '/tmp/skill-system-design-20261222.zip'],
    ['skill-system-design-20261221', 'skill-system-design-20261221.zip']
  ])('keeps a ZIP skill named like a system wrapper ID %s local', (id, sourceUrl) => {
    const skill = { source: 'plugin' as const, sourcePluginId: id, sourceUrl, namespace: id }
    const context = {
      standaloneWrapperIds: new Set([id]),
      localStandaloneWrapperIds: new Set<string>()
    }
    expect(resolveEffectiveSkillSource(skill, context)).toBe('local')
  })

  it('keeps a system import with a wrapper-shaped ID and discovery namespace system', () => {
    const id = 'skill-system-design-20261222'
    expect(
      resolveEffectiveSkillSource(
        {
          source: 'plugin',
          sourceUrl: 'file:///Users/demo/.codex/skills/design',
          sourcePluginId: id,
          namespace: 'codex'
        },
        { standaloneWrapperIds: new Set([id]), localStandaloneWrapperIds: new Set<string>() }
      )
    ).toBe('system')
  })

  it.each(['skill-mcv-archive-deadbeef.zip', '/tmp/skill-mcv-archive-deadbeef.zip'])(
    'keeps archive-installed wrapper skill %s out of Marketplace',
    (sourceUrl) => {
      const id = 'skill-mcv-archive-deadbeef'
      const skill = { source: 'plugin' as const, sourcePluginId: id, sourceUrl, namespace: id }
      const context = {
        standaloneWrapperIds: new Set([id]),
        localStandaloneWrapperIds: new Set<string>()
      }
      expect(resolveEffectiveSkillSource(skill, context)).toBe('local')
      expect(isPluginManagedSkill(skill, context)).toBe(false)
    }
  )

  it.each(['qa-skill-1215', 'skill-mcv-origin-deadbeef', 'skill-system-mcv-origin-deadbeef', 'skill-system-ordinary'])(
    'keeps catalog-confirmed local folder skill %s local',
    (id) => {
      expect(
        resolveEffectiveSkillSource(
          { source: 'plugin', sourceUrl: 'file:///tmp/local-skill', sourcePluginId: id, namespace: id },
          new Set([id])
        )
      ).toBe('local')
    }
  )

  it('preserves system imports whose catalog installation source is local', () => {
    const id = 'skill-system-large-skill-1a2b3c4d'
    expect(
      resolveEffectiveSkillSource(
        {
          source: 'plugin',
          sourceUrl: 'file:///Users/demo/.codex/skills/large-skill',
          sourcePluginId: id,
          namespace: 'codex'
        },
        new Set([id])
      )
    ).toBe('system')
  })

  it('derives the effective skill source for standalone wrapper installs', () => {
    expect(
      resolveEffectiveSkillSource({
        source: 'plugin',
        sourceUrl: 'https://skills.sh/owner/repo/writer',
        sourcePluginId: 'skill-writer-1a2b3c4d'
      })
    ).toBe('marketplace')

    expect(
      resolveEffectiveSkillSource({
        source: 'plugin',
        sourceUrl: 'https://cherryin.com/api/skills/123',
        sourcePluginId: 'cherryin-writer-1a2b3c4d'
      })
    ).toBe('marketplace')

    expect(
      resolveEffectiveSkillSource({
        source: 'plugin',
        sourceUrl: 'https://example.com/sub.zip',
        sourcePluginId: 'sub-writer-1a2b3c4d'
      })
    ).toBe('marketplace')

    expect(
      resolveEffectiveSkillSource({
        source: 'plugin',
        sourceUrl: 'file:///Users/demo/.claude/skills/helper',
        sourcePluginId: 'skill-system-helper-1a2b3c4d'
      })
    ).toBe('system')

    expect(
      resolveEffectiveSkillSource({
        source: 'plugin',
        sourceUrl: 'file:///tmp/my-skill.zip',
        sourcePluginId: 'skill-zip-my-skill-1a2b3c4d'
      })
    ).toBe('local')

    expect(
      resolveEffectiveSkillSource({
        source: 'plugin',
        sourceUrl: 'file:///tmp/dir',
        sourcePluginId: 'skill-local-dir-89abcdef'
      })
    ).toBe('local')

    expect(
      resolveEffectiveSkillSource({
        source: 'plugin',
        sourceUrl: null,
        sourcePluginId: 'acme-tools'
      })
    ).toBe('plugin')
  })
})
