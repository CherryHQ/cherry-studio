import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { buildLocalPluginSources, discoverLocalPlugins } from '../localPluginDiscovery'

const tempRoots: string[] = []

async function makeTempDir(prefix = 'local-plugin-discovery-'): Promise<string> {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), prefix))
  tempRoots.push(dir)
  return dir
}

async function writePluginDir(
  dir: string,
  opts: { id: string; name: string; version?: string; description?: string; withSkill?: boolean; withMcp?: boolean }
) {
  await fs.promises.mkdir(path.join(dir, '.claude-plugin'), { recursive: true })
  await fs.promises.writeFile(
    path.join(dir, '.claude-plugin', 'plugin.json'),
    JSON.stringify({
      id: opts.id,
      name: opts.name,
      version: opts.version ?? '1.0.0',
      description: opts.description ?? `${opts.name} description`
    })
  )
  if (opts.withSkill) {
    const skillDir = path.join(dir, 'skills', 'helper')
    await fs.promises.mkdir(skillDir, { recursive: true })
    await fs.promises.writeFile(
      path.join(skillDir, 'SKILL.md'),
      `---\nname: ${opts.id}-helper\ndescription: Helper skill\n---\nHelper instructions`
    )
  }
  if (opts.withMcp) {
    await fs.promises.writeFile(
      path.join(dir, '.mcp.json'),
      JSON.stringify({ mcpServers: { docs: { command: 'npx', args: ['-y', '@example/docs'] } } })
    )
  }
}

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((dir) => fs.promises.rm(dir, { recursive: true, force: true })))
})

describe('localPluginDiscovery', () => {
  it('builds Claude, Cursor, and Agent Plugins sources respecting CLAUDE_CONFIG_DIR', () => {
    const sources = buildLocalPluginSources('/home/demo', { CLAUDE_CONFIG_DIR: '~/custom-claude' })
    expect(sources.map((s) => [s.name, s.rootDir])).toEqual([
      ['Claude Code', path.join('/home/demo', 'custom-claude', 'plugins')],
      ['Cursor', path.join('/home/demo', '.cursor', 'plugins')],
      ['Agent Plugins', path.join('/home/demo', '.agents', 'plugins')]
    ])
  })

  it('discovers plugins from installed_plugins.json v1/v2 and direct subdirs and merges duplicate placements', async () => {
    const root = await makeTempDir()
    const home = path.join(root, 'home')
    const claudePluginsRoot = path.join(home, '.claude', 'plugins')
    const cursorPluginsRoot = path.join(home, '.cursor', 'plugins')
    const managedPackagesDir = path.join(root, 'managed-packages')

    const v2PluginDir = path.join(claudePluginsRoot, 'cache', 'acme', 'alpha-tools', '1.2.0')
    const v1PluginDir = path.join(claudePluginsRoot, 'cache', 'acme', 'legacy-tools', '0.9.0')
    const cursorAlphaDir = path.join(cursorPluginsRoot, 'alpha-tools')
    const managedCopyDir = path.join(managedPackagesDir, 'managed-pack')

    await writePluginDir(v2PluginDir, {
      id: 'alpha-tools',
      name: 'Alpha Tools',
      version: '1.2.0',
      withSkill: true,
      withMcp: true
    })
    await writePluginDir(v1PluginDir, { id: 'legacy-tools', name: 'Legacy Tools', version: '0.9.0', withMcp: true })
    await writePluginDir(cursorAlphaDir, { id: 'alpha-tools', name: 'Alpha Tools', version: '1.2.0', withSkill: true })
    await writePluginDir(managedCopyDir, { id: 'managed-pack', name: 'Managed Pack', withMcp: true })

    await fs.promises.mkdir(claudePluginsRoot, { recursive: true })
    await fs.promises.writeFile(
      path.join(claudePluginsRoot, 'installed_plugins.json'),
      JSON.stringify({
        version: 2,
        plugins: {
          'alpha-tools@acme': [
            { scope: 'project', installPath: path.join(claudePluginsRoot, 'missing-path') },
            { scope: 'user', installPath: v2PluginDir }
          ],
          'legacy-tools@acme': {
            installPath: v1PluginDir
          }
        }
      })
    )

    const result = await discoverLocalPlugins({
      home,
      managedPackagesDir,
      installedPluginIds: new Set(['legacy-tools']),
      sources: [
        { id: 'claude-code', name: 'Claude Code', rootDir: claudePluginsRoot },
        { id: 'cursor', name: 'Cursor', rootDir: cursorPluginsRoot },
        { id: 'managed', name: 'Managed', rootDir: managedPackagesDir }
      ]
    })

    expect(result).toHaveLength(2)
    expect(result[0]).toMatchObject({
      id: 'alpha-tools',
      name: 'Alpha Tools',
      version: '1.2.0',
      skillCount: 1,
      mcpServerCount: 1,
      status: 'available'
    })
    expect(result[0].placements.map((p) => p.sourceName)).toEqual(['Claude Code', 'Cursor'])
    expect(result[1]).toMatchObject({
      id: 'legacy-tools',
      name: 'Legacy Tools',
      status: 'installed'
    })
  })

  it('skips standalone SKILL.md directories and handles malformed installed_plugins.json gracefully', async () => {
    const root = await makeTempDir()
    const claudePluginsRoot = path.join(root, '.claude', 'plugins')
    const standaloneSkillDir = path.join(claudePluginsRoot, 'only-skill')

    await fs.promises.mkdir(standaloneSkillDir, { recursive: true })
    await fs.promises.writeFile(
      path.join(standaloneSkillDir, 'SKILL.md'),
      '---\nname: standalone-helper\ndescription: Solo skill\n---\nInstructions'
    )
    await fs.promises.writeFile(path.join(claudePluginsRoot, 'installed_plugins.json'), '{not-valid-json')

    const result = await discoverLocalPlugins({
      home: root,
      managedPackagesDir: null,
      installedPluginIds: new Set(),
      sources: [
        { id: 'claude-code', name: 'Claude Code', rootDir: claudePluginsRoot },
        { id: 'missing', name: 'Missing', rootDir: path.join(root, 'does-not-exist') }
      ]
    })

    expect(result).toEqual([])
  })

  it('derives plugin fallback name from installed_plugins.json key when cache directory uses a commit hash without plugin.json', async () => {
    const root = await makeTempDir()
    const claudePluginsRoot = path.join(root, '.claude', 'plugins')
    const hashCacheDir = path.join(
      claudePluginsRoot,
      'cache',
      'anthropic-agent-skills',
      'document-skills',
      'c82f95bc9d46'
    )

    await fs.promises.mkdir(path.join(hashCacheDir, '.claude-plugin'), { recursive: true })
    await fs.promises.writeFile(
      path.join(hashCacheDir, '.claude-plugin', 'marketplace.json'),
      JSON.stringify({ name: 'anthropic-agent-skills', plugins: [] })
    )
    for (const skillName of ['pdf', 'docx']) {
      const skillDir = path.join(hashCacheDir, 'skills', skillName)
      await fs.promises.mkdir(skillDir, { recursive: true })
      await fs.promises.writeFile(
        path.join(skillDir, 'SKILL.md'),
        `---\nname: ${skillName}\ndescription: Handle ${skillName}\n---\nInstructions`
      )
    }
    await fs.promises.writeFile(
      path.join(claudePluginsRoot, 'installed_plugins.json'),
      JSON.stringify({
        version: 2,
        plugins: {
          'document-skills@anthropic-agent-skills': [{ scope: 'user', installPath: hashCacheDir }]
        }
      })
    )

    const result = await discoverLocalPlugins({
      home: root,
      managedPackagesDir: null,
      installedPluginIds: new Set(),
      sources: [{ id: 'claude-code', name: 'Claude Code', rootDir: claudePluginsRoot }]
    })

    expect(result).toHaveLength(1)
    expect(result[0]).toMatchObject({
      id: 'document-skills',
      name: 'Document Skills',
      skillCount: 2
    })
  })
})
