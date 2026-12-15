import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { parsePluginPackage } from '../package/parser'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function writeFile(baseDir: string, relPath: string, content: string): void {
  const full = path.join(baseDir, relPath)
  fs.mkdirSync(path.dirname(full), { recursive: true })
  fs.writeFileSync(full, content, 'utf-8')
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('parsePluginPackage', () => {
  it('parses multi-manifest repo (cloudflare/skills layout), enriches display metadata, and deduplicates 3 MCP configs', async () => {
    const root = makeTempDir('plugin-parser-cloudflare-')
    writeFile(
      root,
      'plugin.json',
      JSON.stringify({
        name: 'cloudflare',
        version: '1.0.4',
        description: 'Official Cloudflare skills and docs MCP'
      })
    )
    writeFile(
      root,
      '.codex-plugin/plugin.json',
      JSON.stringify({
        name: 'cloudflare',
        interface: {
          displayName: 'Cloudflare',
          shortDescription: 'Build and debug Cloudflare Workers apps',
          longDescription: 'Official skills and MCP servers for Cloudflare Workers, Wrangler, and Durable Objects.',
          developerName: 'Cloudflare, Inc.',
          category: 'Developer Tools',
          capabilities: ['Interactive', 'Write'],
          websiteURL: 'https://developers.cloudflare.com',
          privacyPolicyURL: 'https://www.cloudflare.com/privacypolicy/',
          termsOfServiceURL: 'https://www.cloudflare.com/website-terms/',
          defaultPrompt: ['Audit my Worker bundle size', 'Debug a Durable Object alarm'],
          brandColor: '#F38020',
          logo: './assets/logo.svg'
        }
      })
    )
    writeFile(
      root,
      'assets/logo.svg',
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg>'
    )
    writeFile(
      root,
      'skills/wrangler/SKILL.md',
      '---\nname: wrangler\ndescription: Run and troubleshoot Wrangler CLI commands\n---\n# Wrangler\n'
    )
    writeFile(
      root,
      'skills/web-perf/SKILL.md',
      '---\nname: web-perf\ndescription: Audit Core Web Vitals\n---\n# Web Perf\n'
    )
    // All 3 MCP config formats present simultaneously — mcp.json must win without duplicating
    writeFile(
      root,
      'mcp.json',
      JSON.stringify({
        mcpServers: {
          docs: { type: 'streamable-http', url: 'https://docs.mcp.cloudflare.com/mcp' }
        }
      })
    )
    writeFile(
      root,
      '.mcp.json',
      JSON.stringify({
        mcpServers: {
          docs: { type: 'http', url: 'https://docs.mcp.cloudflare.com/mcp' }
        }
      })
    )
    writeFile(
      root,
      'mcp_config.json',
      JSON.stringify({
        mcpServers: {
          docs: { serverUrl: 'https://docs.mcp.cloudflare.com/mcp' }
        }
      })
    )

    const parsed = await parsePluginPackage(root)

    expect(parsed.id).toBe('cloudflare')
    expect(parsed.version).toBe('1.0.4')
    expect(parsed.manifestSource).toBe('plugin.json')
    expect(parsed.display.displayName).toBe('Cloudflare')
    expect(parsed.display.developerName).toBe('Cloudflare, Inc.')
    expect(parsed.display.category).toBe('Developer Tools')
    expect(parsed.display.capabilities).toEqual(['Interactive', 'Write'])
    expect(parsed.display.websiteUrl).toBe('https://developers.cloudflare.com/')
    expect(parsed.display.privacyPolicyUrl).toBe('https://www.cloudflare.com/privacypolicy/')
    expect(parsed.display.termsOfServiceUrl).toBe('https://www.cloudflare.com/website-terms/')
    expect(parsed.display.starterPrompts).toEqual(['Audit my Worker bundle size', 'Debug a Durable Object alarm'])
    expect(parsed.display.logoDataUrl).toMatch(/^data:image\/svg\+xml;base64,/)

    expect(parsed.skills.map((s) => s.id)).toEqual(['web-perf', 'wrangler'])
    expect(parsed.mcpServers).toHaveLength(1)
    expect(parsed.mcpServers[0]).toMatchObject({
      key: 'docs',
      type: 'streamableHttp',
      baseUrl: 'https://docs.mcp.cloudflare.com/mcp',
      sourceFile: 'mcp.json'
    })
  })

  it('normalizes mcp_config.json serverUrl and .mcp.json http transport to streamableHttp', async () => {
    const rootA = makeTempDir('plugin-parser-mcp-config-')
    writeFile(rootA, 'plugin.json', JSON.stringify({ name: 'alpha' }))
    writeFile(
      rootA,
      'mcp_config.json',
      JSON.stringify({ mcpServers: { api: { serverUrl: 'https://mcp.example.com/v1' } } })
    )
    const parsedA = await parsePluginPackage(rootA)
    expect(parsedA.mcpServers).toHaveLength(1)
    expect(parsedA.mcpServers[0]).toMatchObject({
      type: 'streamableHttp',
      baseUrl: 'https://mcp.example.com/v1',
      sourceFile: 'mcp_config.json'
    })

    const rootB = makeTempDir('plugin-parser-dot-mcp-')
    writeFile(rootB, 'plugin.json', JSON.stringify({ name: 'beta' }))
    writeFile(
      rootB,
      '.mcp.json',
      JSON.stringify({ mcpServers: { api: { type: 'http', url: 'http://127.0.0.1:8787/mcp' } } })
    )
    const parsedB = await parsePluginPackage(rootB)
    expect(parsedB.mcpServers).toHaveLength(1)
    expect(parsedB.mcpServers[0]).toMatchObject({
      type: 'streamableHttp',
      baseUrl: 'http://127.0.0.1:8787/mcp',
      sourceFile: '.mcp.json'
    })
  })

  it('expands PLUGIN_ROOT and PLUGIN_DATA only in stdio args/env/cwd and isolates unsafe servers', async () => {
    const root = makeTempDir('plugin-parser-stdio-')
    const dataDir = makeTempDir('plugin-parser-data-')
    const realRoot = fs.realpathSync(root)
    const realData = fs.realpathSync(dataDir)

    writeFile(root, 'plugin.json', JSON.stringify({ name: 'stdio-demo', version: '2.0.0' }))
    writeFile(root, 'bin/server.js', 'console.log("ok")')
    writeFile(
      root,
      'mcp.json',
      JSON.stringify({
        mcpServers: {
          local: {
            command: './bin/server.js',
            args: ['--root', '${PLUGIN_ROOT}', '--state', '${PLUGIN_DATA}/db'],
            env: { CONFIG_PATH: '${PLUGIN_ROOT}/cfg.json', DATA_DIR: '${PLUGIN_DATA}' },
            cwd: '${PLUGIN_DATA}'
          },
          remote: {
            type: 'streamable-http',
            url: 'https://example.com/${PLUGIN_ROOT}',
            headers: { 'X-Raw': '${PLUGIN_DATA}' }
          },
          escapedCmd: {
            command: '../escape.sh'
          },
          escapedCwd: {
            command: 'node',
            cwd: '/etc'
          },
          insecureRemote: {
            type: 'streamable-http',
            url: 'http://remote.example.com/mcp'
          }
        }
      })
    )

    const parsed = await parsePluginPackage(root, { pluginDataDir: realData })

    expect(parsed.mcpServers.map((s) => s.key)).toEqual(['local', 'remote'])
    const local = parsed.mcpServers[0]
    expect(local.command).toBe(path.join(realRoot, 'bin/server.js'))
    expect(local.args).toEqual(['--root', realRoot, '--state', `${realData}/db`])
    expect(local.env).toEqual({
      PLUGIN_ROOT: realRoot,
      PLUGIN_DATA: realData,
      CONFIG_PATH: `${realRoot}/cfg.json`,
      DATA_DIR: realData
    })
    expect(local.cwd).toBe(realData)

    // Remote URL and headers MUST NOT expand placeholders
    const remote = parsed.mcpServers[1]
    expect(remote.baseUrl).toContain('%7BPLUGIN_ROOT%7D')
    expect(remote.headers).toEqual({ 'X-Raw': '${PLUGIN_DATA}' })

    expect(parsed.diagnostics.map((d) => d.code)).toEqual(
      expect.arrayContaining(['MCP_COMMAND_OUTSIDE_PACKAGE', 'MCP_CWD_OUTSIDE_ALLOWED_ROOTS', 'MCP_INVALID_URL'])
    )
  })

  it('supports bare standalone SKILL.md packages as single-skill plugins', async () => {
    const root = makeTempDir('plugin-parser-bare-skill-')
    writeFile(
      root,
      'SKILL.md',
      '---\nname: pdf-audit\ndescription: Inspect PDF layout and accessibility\nversion: 0.2.0\nauthor: Docs Team\n---\n# PDF Audit\n'
    )

    const parsed = await parsePluginPackage(root)

    expect(parsed.id).toBe('pdf-audit')
    expect(parsed.manifestSource).toBe('SKILL.md')
    expect(parsed.version).toBe('0.2.0')
    expect(parsed.display.developerName).toBe('Docs Team')
    expect(parsed.skills).toHaveLength(1)
    expect(parsed.skills[0]).toMatchObject({
      id: 'pdf-audit',
      name: 'pdf-audit',
      relativeDir: '.'
    })
  })

  it('rejects invalid canonical plugin.json names and isolates symlink skill escapes', async () => {
    const invalidRoot = makeTempDir('plugin-parser-bad-name-')
    writeFile(invalidRoot, 'plugin.json', JSON.stringify({ name: 'Bad--Name' }))
    await expect(parsePluginPackage(invalidRoot)).rejects.toThrow(/invalid plugin name/i)

    const escapeRoot = makeTempDir('plugin-parser-symlink-')
    const outsideDir = makeTempDir('plugin-parser-outside-')
    writeFile(outsideDir, 'SKILL.md', '---\nname: escaped\ndescription: outside\n---\n# Escape\n')
    writeFile(escapeRoot, 'plugin.json', JSON.stringify({ name: 'safe-plugin' }))
    writeFile(escapeRoot, 'skills/valid/SKILL.md', '---\nname: valid\ndescription: ok\n---\n# Valid\n')
    fs.symlinkSync(outsideDir, path.join(escapeRoot, 'skills/escaped'), 'dir')

    const parsed = await parsePluginPackage(escapeRoot)
    expect(parsed.skills.map((s) => s.id)).toEqual(['valid'])
    expect(parsed.diagnostics).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: 'SKILL_PATH_ESCAPES_PACKAGE' })])
    )
  })

  it('discovers valid Cherry server entry declarations and rejects escaping or non-JS server entries', async () => {
    const validRoot = makeTempDir('plugin-parser-server-valid-')
    writeFile(validRoot, 'com.cherryai.studio/server/index.mjs', 'export default { id: "srv-demo" }\n')
    writeFile(
      validRoot,
      'plugin.json',
      JSON.stringify({
        name: 'srv-demo',
        version: '1.2.3',
        extensions: {
          'com.cherryai.studio': {
            entry: { server: './com.cherryai.studio/server/index.mjs' },
            isolation: 'dedicated',
            permissions: ['plugin.log', 'cap.cache.*', 'cap.network.fetch', 'cap.unknown'],
            network: { hosts: ['API.Example.com', '127.0.0.1', '*.wildcard.com'] }
          }
        }
      })
    )

    const validParsed = await parsePluginPackage(validRoot)
    expect(validParsed.serverRuntime).toEqual({
      entryPath: 'com.cherryai.studio/server/index.mjs',
      absoluteEntryPath: path.join(fs.realpathSync(validRoot), 'com.cherryai.studio/server/index.mjs'),
      isolation: 'dedicated',
      permissions: ['cap.cache.clear', 'cap.cache.delete', 'cap.cache.get', 'cap.cache.set', 'cap.network.fetch'],
      networkHosts: ['api.example.com']
    })
    expect(validParsed.diagnostics.map((d) => d.code)).toEqual(
      expect.arrayContaining(['INVALID_PERMISSION', 'INVALID_NETWORK_HOST'])
    )

    const badRoot = makeTempDir('plugin-parser-server-bad-')
    const outsideEntry = makeTempDir('plugin-parser-server-outside-')
    writeFile(outsideEntry, 'evil.mjs', 'export default {}\n')
    fs.symlinkSync(path.join(outsideEntry, 'evil.mjs'), path.join(badRoot, 'escape.mjs'))
    writeFile(
      badRoot,
      'plugin.json',
      JSON.stringify({
        name: 'srv-bad',
        extensions: {
          'com.cherryai.studio': {
            entry: { server: './escape.mjs' }
          }
        }
      })
    )

    const badParsed = await parsePluginPackage(badRoot)
    expect(badParsed.serverRuntime).toBeUndefined()
    expect(badParsed.diagnostics).toContainEqual(
      expect.objectContaining({
        level: 'error',
        code: 'SERVER_ENTRY_INVALID'
      })
    )
  })

  it('parses .dxt / .mcpb manifest.json with platform overrides, placeholder stripping, and metadata projection', async () => {
    const root = makeTempDir('plugin-parser-dxt-')
    writeFile(root, 'server/index.js', 'console.log("dxt")')
    writeFile(root, 'assets/icon.png', 'png-bytes')
    writeFile(
      root,
      'manifest.json',
      JSON.stringify({
        dxt_version: '0.1',
        name: 'Acme DXT Server',
        display_name: 'Acme DXT Display',
        version: '2.1.0',
        description: 'Short DXT description',
        long_description: 'Long DXT description',
        icon: './assets/icon.png',
        homepage: 'https://acme.example/docs',
        keywords: ['search', 'tools'],
        author: { name: 'Acme Corp', url: 'https://acme.example' },
        server: {
          type: 'node',
          entry_point: 'server/index.js',
          mcp_config: {
            command: 'node',
            args: ['${__dirname}/server/index.js', '--token=${user_config.apiKey}', '--mode=fast'],
            env: { SAFE_FLAG: '1' },
            platform_overrides: {
              [process.platform]: {
                args: ['${__dirname}/server/index.js', '--key=${user_config.secret}', '--override=1'],
                env: { PLATFORM_FLAG: 'yes' }
              }
            }
          }
        }
      })
    )

    const parsed = await parsePluginPackage(root, { pluginDataDir: '/tmp/plugin-data/acme-dxt-server' })
    expect(parsed.manifestSource).toBe('manifest.json')
    expect(parsed.id).toBe('acme-dxt-server')
    expect(parsed.display.displayName).toBe('Acme DXT Display')
    expect(parsed.display.logoDataUrl).toMatch(/^data:image\/png;base64,/)
    expect(parsed.mcpServers).toHaveLength(1)
    expect(parsed.mcpServers[0]).toMatchObject({
      key: 'default',
      name: 'Acme DXT Display',
      type: 'stdio',
      description: 'Short DXT description',
      provider: 'Acme Corp',
      providerUrl: 'https://acme.example/',
      tags: ['search', 'tools'],
      command: 'node',
      args: [path.join(fs.realpathSync(root), 'server', 'index.js'), '--override=1'],
      env: {
        SAFE_FLAG: '1',
        PLATFORM_FLAG: 'yes',
        PLUGIN_ROOT: fs.realpathSync(root),
        PLUGIN_DATA: '/tmp/plugin-data/acme-dxt-server'
      }
    })
  })

  it('keeps remote https icon URLs on DXT mcpServers without touching the local filesystem', async () => {
    const root = makeTempDir('plugin-parser-dxt-remote-icon-')
    writeFile(
      root,
      'manifest.json',
      JSON.stringify({
        manifest_version: '0.2',
        name: 'remote-icon-mcpb',
        version: '1.0.0',
        icon: 'https://cdn.acme.example/icon.png',
        server: {
          type: 'node',
          entry_point: 'index.js',
          mcp_config: { command: 'npx', args: ['-y', '@acme/server'] }
        }
      })
    )

    const parsed = await parsePluginPackage(root)
    expect(parsed.display.logoDataUrl).toBeUndefined()
    expect(parsed.mcpServers[0]?.logoUrl).toBe('https://cdn.acme.example/icon.png')
    expect(parsed.diagnostics).toEqual([])
  })

  it('rejects dangerous env keys and path traversal commands in both DXT/MCPB and plugin.json packages', async () => {
    const dxtBadEnvRoot = makeTempDir('plugin-parser-dxt-bad-env-')
    writeFile(
      dxtBadEnvRoot,
      'manifest.json',
      JSON.stringify({
        dxt_version: '0.1',
        name: 'bad-dxt',
        version: '1.0.0',
        server: {
          type: 'node',
          entry_point: 'index.js',
          mcp_config: {
            command: 'node',
            args: ['index.js'],
            env: { NODE_OPTIONS: '--require ./evil.js' }
          }
        }
      })
    )
    await expect(parsePluginPackage(dxtBadEnvRoot)).rejects.toThrow(/not allowed/i)

    const pluginBadMcpRoot = makeTempDir('plugin-parser-plugin-bad-mcp-')
    writeFile(pluginBadMcpRoot, 'plugin.json', JSON.stringify({ name: 'bad-plugin', version: '1.0.0' }))
    writeFile(
      pluginBadMcpRoot,
      'mcp.json',
      JSON.stringify({
        mcpServers: {
          unsafeEnv: { command: 'npx', args: ['foo'], env: { DYLD_INSERT_LIBRARIES: '/tmp/evil.dylib' } },
          unsafeArgs: { command: 'npx', args: ['../secret/file'] },
          unsafeCmd: { command: '../outside/bin', args: [] }
        }
      })
    )

    const parsed = await parsePluginPackage(pluginBadMcpRoot)
    expect(parsed.mcpServers).toEqual([])
    expect(parsed.rejectedMcpServerKeys).toEqual(['unsafeEnv', 'unsafeArgs', 'unsafeCmd'])
    expect(parsed.diagnostics.map((d) => d.code)).toEqual([
      'MCP_UNSAFE_CONFIG',
      'MCP_UNSAFE_CONFIG',
      'MCP_COMMAND_OUTSIDE_PACKAGE'
    ])
  })

  it('allows relative sibling args within package when cwd is a subdirectory and rejects escaping/symlinked args', async () => {
    const pkgRoot = makeTempDir('plugin-parser-cwd-args-')
    const outsideDir = makeTempDir('plugin-parser-cwd-outside-')
    const realRoot = fs.realpathSync(pkgRoot)

    writeFile(pkgRoot, 'plugin.json', JSON.stringify({ name: 'cwd-args-plugin', version: '1.0.0' }))
    writeFile(pkgRoot, 'server/index.js', 'console.log("ok")')
    writeFile(pkgRoot, 'config.json', '{}')
    writeFile(pkgRoot, 'shared/settings.json', '{}')
    writeFile(outsideDir, 'secret.json', '{}')
    fs.symlinkSync(path.join(outsideDir, 'secret.json'), path.join(pkgRoot, 'leaked.json'))

    writeFile(
      pkgRoot,
      'mcp.json',
      JSON.stringify({
        mcpServers: {
          validSibling: {
            command: 'node',
            cwd: './server',
            args: ['index.js', '../config.json', '--cfg=../shared/settings.json']
          },
          escapingSibling: {
            command: 'node',
            cwd: './server',
            args: ['../../outside.json']
          },
          symlinkEscapingSibling: {
            command: 'node',
            cwd: './server',
            args: ['../leaked.json']
          }
        }
      })
    )

    const parsed = await parsePluginPackage(pkgRoot)
    expect(parsed.mcpServers).toHaveLength(1)
    expect(parsed.mcpServers[0]).toMatchObject({
      key: 'validSibling',
      cwd: path.join(realRoot, 'server'),
      args: ['index.js', '../config.json', '--cfg=../shared/settings.json']
    })
    expect(parsed.rejectedMcpServerKeys).toEqual(['escapingSibling', 'symlinkEscapingSibling'])
    expect(parsed.diagnostics.filter((d) => d.code === 'MCP_UNSAFE_CONFIG')).toHaveLength(2)
  })

  it('parses single nested SKILL.md directories and multi-skill collections without plugin.json', async () => {
    const nestedSingleRoot = makeTempDir('plugin-parser-nested-single-')
    writeFile(
      nestedSingleRoot,
      'skills/solo/SKILL.md',
      '---\nname: solo-skill\ndescription: Nested single skill\nversion: 1.4.0\n---\n# Solo\n'
    )

    const singleParsed = await parsePluginPackage(nestedSingleRoot, {
      pluginIdOverride: 'skill-solo-custom',
      displayNameOverride: 'Solo Display'
    })
    expect(singleParsed.manifestSource).toBe('SKILL.md')
    expect(singleParsed.id).toBe('skill-solo-custom')
    expect(singleParsed.display.displayName).toBe('Solo Display')
    expect(singleParsed.skills).toHaveLength(1)
    expect(singleParsed.skills[0]).toMatchObject({
      id: 'skill-solo-custom',
      relativeDir: 'skills/solo'
    })

    const collectionRoot = makeTempDir('plugin-parser-multi-skills-')
    const escapedSkillDir = makeTempDir('plugin-parser-collection-escape-')
    writeFile(escapedSkillDir, 'SKILL.md', '---\nname: escaped-skill\ndescription: outside\n---\n# Escaped\n')
    writeFile(collectionRoot, 'skills/one/SKILL.md', '---\nname: Skill One\ndescription: First\n---\n# One\n')
    writeFile(collectionRoot, 'skills/two/SKILL.md', '---\nname: Skill Two\ndescription: Second\n---\n# Two\n')
    writeFile(
      collectionRoot,
      'nested/中文技能/SKILL.md',
      '---\nname: 中文技能\ndescription: Unicode fallback\n---\n# CJK\n'
    )
    fs.symlinkSync(escapedSkillDir, path.join(collectionRoot, 'skills/escaped'), 'dir')

    const parsed = await parsePluginPackage(collectionRoot, { fallbackName: 'Skill Bundle' })
    expect(parsed.manifestSource).toBe('skills-collection')
    expect(parsed.id).toBe('skill-bundle')
    expect(parsed.skills).toHaveLength(3)
    const ids = parsed.skills.map((s) => s.id)
    expect(new Set(ids).size).toBe(3)
    expect(ids).toEqual(expect.arrayContaining(['one', 'two']))
    expect(ids.some((skillId) => /^s-[a-f0-9]+$/.test(skillId))).toBe(true)
    expect(parsed.diagnostics).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: 'SKILL_PATH_ESCAPES_PACKAGE' })])
    )
  })

  it('ignores stray metadata-only plugin.json when parseMode is skills-only', async () => {
    const root = makeTempDir('plugin-parser-skills-only-')
    writeFile(root, 'plugin.json', JSON.stringify({ name: 'stray-plugin', version: '9.9.9', description: 'Stray' }))
    writeFile(root, 'SKILL.md', '---\nname: solo-skill\ndescription: Root skill\nversion: 1.2.3\n---\n# Solo\n')

    const autoParsed = await parsePluginPackage(root, { pluginIdOverride: 'skill-local-abc' })
    expect(autoParsed.id).toBe('stray-plugin')
    expect(autoParsed.skills).toEqual([])

    const skillsOnlyParsed = await parsePluginPackage(root, {
      parseMode: 'skills-only',
      pluginIdOverride: 'skill-local-abc'
    })
    expect(skillsOnlyParsed.id).toBe('skill-local-abc')
    expect(skillsOnlyParsed.manifestSource).toBe('SKILL.md')
    expect(skillsOnlyParsed.mcpServers).toEqual([])
    expect(skillsOnlyParsed.skills).toHaveLength(1)
    expect(skillsOnlyParsed.skills[0]).toMatchObject({
      id: 'skill-local-abc',
      name: 'solo-skill',
      relativeDir: '.'
    })
  })

  it.each(['mcp.json', '.mcp.json', 'mcp_config.json'] as const)(
    'discovers standalone %s packages in auto parseMode while ignoring them in skills-only mode',
    async (filename) => {
      const root = makeTempDir('plugin-parser-standalone-mcp-')
      writeFile(
        root,
        filename,
        JSON.stringify({
          mcpServers: {
            standalone: {
              command: 'npx',
              args: ['-y', '@example/server']
            }
          }
        })
      )

      const autoParsed = await parsePluginPackage(root, { fallbackName: 'Standalone Bundle' })
      expect(autoParsed.manifestSource).toBe(filename)
      expect(autoParsed.id).toBe('standalone-bundle')
      expect(autoParsed.skills).toEqual([])
      expect(autoParsed.mcpServers).toHaveLength(1)
      expect(autoParsed.mcpServers[0]).toMatchObject({
        key: 'standalone',
        command: 'npx',
        args: ['-y', '@example/server'],
        relativeDir: '.'
      })

      await expect(
        parsePluginPackage(root, { parseMode: 'skills-only', fallbackName: 'Standalone Bundle' })
      ).rejects.toThrow(/Package does not contain SKILL\.md/)
    }
  )

  it('includes mcp.json servers alongside SKILL.md when parseMode is auto', async () => {
    const root = makeTempDir('plugin-parser-mixed-skill-mcp-')
    writeFile(root, 'SKILL.md', '---\nname: mixed-skill\ndescription: Mixed package\n---\n# Mixed\n')
    writeFile(
      root,
      'mcp.json',
      JSON.stringify({
        mcpServers: {
          helper: {
            command: 'node',
            args: ['helper.js']
          }
        }
      })
    )
    writeFile(root, 'helper.js', 'console.log("ok")')

    const parsed = await parsePluginPackage(root)
    expect(parsed.manifestSource).toBe('SKILL.md')
    expect(parsed.skills).toHaveLength(1)
    expect(parsed.mcpServers).toHaveLength(1)
    expect(parsed.mcpServers[0]).toMatchObject({ key: 'helper', relativeDir: '.' })
  })
})
