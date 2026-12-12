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
})
