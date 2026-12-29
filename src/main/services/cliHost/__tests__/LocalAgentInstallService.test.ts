import '@data/services/AgentGlobalSkillService'
import fs from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { MockMainCacheServiceUtils } from '@test-mocks/main/CacheService'
import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { agentService } from '@data/services/AgentService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { resolveAcpLaunch } from '@main/ai/runtime/acp/acpLaunch'
import { resolveRequiredRuntime } from '@main/ai/runtime/cli/runtimeDependency'
import { resolveCodexLaunch } from '@main/ai/runtime/codex/codexLaunch'
import { BaseService } from '@main/core/lifecycle'
import { detectLocalAgents } from '@main/services/localRuntime/localAgentCli'
import type { LocalAgentConfiguration, LocalAgentRuntime } from '@shared/ai/localAgent'

import { formatInstallErrorDetail, LocalAgentInstallService, mergeInstallProxyEnv } from '../LocalAgentInstallService'

vi.mock('@main/ai/runtime/cli/runtimeDependency', () => ({ resolveRequiredRuntime: vi.fn() }))

const state = vi.hoisted(() => ({
  runtimeAvailable: true,
  root: '',
  name: 'kilo',
  manager: '',
  pnpm: '',
  bun: '',
  target: '',
  existing: '',
  managed: {} as Record<string, string>,
  systemPaths: {} as Record<string, string>,
  bundledClaude: undefined as { path: string; version: string } | undefined,
  exit: '0',
  busy: false,
  busySessions: {} as Record<
    string,
    Partial<Record<'foreground' | 'runtime' | 'archive' | 'idle' | 'teardown', boolean>>
  >,
  runningHosts: {} as Record<string, boolean>,
  openSessions: [] as string[],
  liveSessions: {} as Record<string, LocalAgentRuntime>,
  removeBlocked: false,
  china: false,
  registry: 'https://registry.npmjs.org/',
  env: {} as Record<string, string>
}))
vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  const fs = await import('node:fs')
  return mockApplicationFactory({
    BinaryManager: {
      removeTool: async ({ name }: { name: string }) => {
        if (name !== 'kilo' || state.removeBlocked) return { status: 'cleanup_blocked', reason: 'conflict' }
        fs.unlinkSync(state.existing)
        state.existing = ''
        return { status: 'removed' }
      },
      getToolSnapshots: async (names: string[]) =>
        Object.fromEntries(
          names.map((name) => [
            name,
            {
              name,
              availability:
                name === 'bun' && state.runtimeAvailable
                  ? { source: 'system', path: '/user/bin/bun' }
                  : state.systemPaths[name]
                    ? { source: 'system', path: state.systemPaths[name] }
                    : name === 'claude' && state.bundledClaude
                      ? {
                          source: 'bundled',
                          path: state.bundledClaude.path,
                          version: state.bundledClaude.version
                        }
                      : fs.existsSync(path.join(state.root, name))
                        ? { source: 'system', path: path.join(state.root, name) }
                        : state.managed[name] || (name === state.name && state.existing)
                          ? { source: 'mise', path: state.managed[name] || state.existing }
                          : { source: 'none' }
            }
          ])
        )
    },
    AgentSessionRuntimeService: {
      listTrackedSessionIds: () => [
        ...new Set([...state.openSessions, ...Object.keys(state.liveSessions), ...Object.keys(state.busySessions)])
      ],
      getConnectedLocalRuntime: (sessionId: string) => state.liveSessions[sessionId],
      getSessionBusyState: (
        sessionId: string,
        options?: { scope?: 'foreground' | 'runtime' | 'archive' | 'idle' | 'teardown' }
      ) => {
        const scope = options?.scope ?? 'idle'
        const entry = state.busySessions[sessionId]
        const scoped = scope === 'teardown' ? (entry?.teardown ?? (entry?.idle || entry?.archive)) : entry?.[scope]
        if (scoped !== undefined) return { busy: scoped }
        return { busy: state.busy && state.openSessions.includes(sessionId) }
      },
      closeIdleSessions: async (sessionIds: readonly string[]) => {
        if (
          sessionIds.some(
            (sessionId) =>
              state.busySessions[sessionId]?.runtime === true || (state.busy && state.openSessions.includes(sessionId))
          )
        )
          return false
        state.openSessions = state.openSessions.filter((id) => !sessionIds.includes(id))
        return true
      }
    },
    ...{
      ClaudeCodeBinaryService: {
        getInstalledExecutable: () => state.bundledClaude?.path,
        getStatus: () => (state.bundledClaude ? { version: state.bundledClaude.version } : undefined)
      },
      LocalAgentWebUiService: {
        isRunning: (id: string) => state.runningHosts[id] === true,
        stop: async () => {}
      },
      OpenClawService: {
        isRunning: () => state.runningHosts.openclaw === true,
        stopGateway: async () => ({ success: true })
      },
      CodeBuddyWebUiService: {
        isRunning: () => state.runningHosts['codebuddy-code'] === true,
        stop: async () => {}
      },
      HermesDashboardService: {
        isRunning: () => state.runningHosts.hermes === true,
        stop: async () => {}
      },
      DeepSeekHarnessService: {
        isRunning: () => state.runningHosts['deepseek-harness'] === true,
        stop: async () => {}
      }
    },
    IpcApiService: { broadcast: () => {} }
  })
})
vi.mock('@main/services/RegionService', () => ({ regionService: { isInChina: async () => state.china } }))
vi.mock('@main/utils/shellEnv', () => ({
  refreshShellEnv: async () => ({}),
  getRawShellEnv: async () => ({
    PATH: process.env.PATH!,
    INSTALL_ROOT: state.root,
    INSTALL_NAME: state.name,
    INSTALL_TARGET: state.target,
    INSTALL_EXIT: state.exit,
    INSTALL_REGISTRY: state.registry,
    ...state.env
  })
}))
vi.mock('@main/utils/commandResolver', () => ({
  findExecutableInEnv: async (name: string) =>
    name === 'bun'
      ? state.bun || (state.runtimeAvailable || fs.existsSync(path.join(state.root, 'bun')) ? '/user/bin/bun' : null)
      : name === 'pnpm'
        ? state.pnpm || null
        : name === 'amp'
          ? fs.existsSync(path.join(state.root, 'amp'))
            ? path.join(state.root, 'amp')
            : null
          : state.manager || null
}))

describe('local agent system installation', () => {
  setupTestDatabase()

  beforeEach(async () => {
    BaseService.resetInstances()
    MockMainPreferenceServiceUtils.resetMocks()
    MockMainCacheServiceUtils.resetMocks()
    state.runtimeAvailable = true
    state.name = 'kilo'
    state.root = await mkdtemp(path.join(os.tmpdir(), 'agent system install '))
    state.manager = path.join(state.root, 'npm')
    state.pnpm = ''
    state.bun = ''
    state.target = state.root
    state.existing = ''
    state.managed = {}
    state.systemPaths = {}
    state.bundledClaude = undefined
    state.exit = '0'
    state.busy = false
    state.busySessions = {}
    state.runningHosts = {}
    state.openSessions = []
    state.liveSessions = {}
    state.removeBlocked = false
    state.china = false
    state.registry = 'https://registry.npmjs.org/'
    state.env = {}
    vi.mocked(resolveRequiredRuntime).mockImplementation(async () =>
      state.runtimeAvailable
        ? { source: 'system', path: '/user/bin/bun' }
        : fs.existsSync(path.join(state.root, 'bun'))
          ? { source: 'system', path: path.join(state.root, 'bun') }
          : state.managed.bun
            ? { source: 'mise', path: state.managed.bun }
            : undefined
    )
    vi.mocked(application.getPath).mockImplementation((key, filename) =>
      path.join(key === 'sys.home' ? state.root : path.join(state.root, key), ...(filename ? [filename] : []))
    )
    await writeFile(
      state.manager,
      `#!/usr/bin/env node
const fs = require('fs'); const root = process.env.INSTALL_ROOT;
if (process.argv[2] === 'tool' && process.argv[3] === 'dir') { process.stdout.write(process.env.INSTALL_TARGET); }
else if (process.argv[2] === 'config') { process.stdout.write(process.env.INSTALL_REGISTRY); }
else if (process.argv[2] === 'root' || process.argv[2] === 'prefix') { if (process.env.FAIL_ROOT) { process.stderr.write('npm root unavailable'); process.exit(1); } process.stdout.write(process.env.INSTALL_TARGET); }
else {
fs.appendFileSync(root + '/sources', (process.env.NPM_CONFIG_REGISTRY || process.env.UV_DEFAULT_INDEX || 'original') + '\\n');
fs.appendFileSync(root + '/proxy-env', JSON.stringify({ HTTP_PROXY: process.env.HTTP_PROXY, HTTPS_PROXY: process.env.HTTPS_PROXY, NO_PROXY: process.env.NO_PROXY, CHERRY_STUDIO_NODE_PROXY_RULES: process.env.CHERRY_STUDIO_NODE_PROXY_RULES }) + '\\n');
if (process.env.FAIL_MIRROR && (process.env.NPM_CONFIG_REGISTRY || process.env.UV_DEFAULT_INDEX)) process.exit(1);
fs.appendFileSync(root + '/calls', JSON.stringify(process.argv.slice(2)) + '\\n');
if (process.argv[2] === 'uninstall') { const pkg = process.argv[4]; if (process.env.KEEP_PACKAGE !== pkg) { const meta = JSON.parse(fs.readFileSync(process.env.INSTALL_TARGET + '/' + pkg + '/package.json')); for (const name of Object.keys(meta.bin)) fs.unlinkSync(root + '/' + name); if (process.env.KEEP_PACKAGE_FILES !== pkg) fs.rmSync(process.env.INSTALL_TARGET + '/' + pkg, {recursive:true}); } }
else if (process.argv[2] === 'tool' && process.argv[3] === 'uninstall') { fs.unlinkSync(root + '/' + process.env.INSTALL_NAME); fs.rmSync(process.env.INSTALL_TARGET + '/' + process.argv[4], {recursive:true}); }
else if (process.env.INSTALL_EXIT === '0') {
const dependencies = {'bun':'bun','@ampcode/cli':'amp','@earendil-works/pi-coding-agent':'pi'};
const dependency = process.argv.find(arg => dependencies[arg]);
const native = dependency ? dependencies[dependency] : process.argv.some(arg => arg.includes('https://antigravity.google/cli/install')) ? 'agy' : undefined;
if (native === 'agy' && process.env.VENDOR_NOTICE) process.stdout.write(process.env.VENDOR_NOTICE);
if (!native || !process.env.SKIP_NATIVE) { const target = root + '/' + (native || process.env.INSTALL_NAME); if (process.env.BROKEN_STUB) { fs.writeFileSync(target, 'x'.repeat(500)); } else { fs.writeFileSync(target, (process.env.INSTALL_SHEBANG || '#!/usr/bin/env node') + '\\nif (!process.env.SILENT_STUB) console.log("1.0.0")\\n'); fs.chmodSync(target, 0o755); } }
for (const name of ['@langchain/anthropic', '@langchain/openai']) if (process.argv.includes(name)) {
const directory = root + '/node_modules/' + name; fs.mkdirSync(directory, {recursive:true}); fs.writeFileSync(directory + '/package.json', '{}'); fs.writeFileSync(directory + '/index.js', 'module.exports = {}');
}
}
else if (process.env.INSTALL_STDOUT) process.stdout.write(process.env.INSTALL_STDOUT);
else process.stderr.write(process.env.INSTALL_STDERR || 'installation failed');
process.exit(Number(process.env.INSTALL_EXIT)); }
`
    )
    await chmod(state.manager, 0o755)
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        json: async () => ({
          agents: [
            { id: 'kilo', distribution: { npx: { package: '@kilocode/cli@7.8.1' } } },
            { id: 'pi-acp', distribution: { npx: { package: 'pi-acp@0.0.34' } } },
            { id: 'amp-acp', distribution: { npx: { package: 'amp-acp' } } }
          ]
        })
      }))
    )
  })
  afterEach(async () => {
    MockApplicationUtils.resetServices()
    vi.unstubAllGlobals()
    await rm(state.root, { recursive: true, force: true })
  })

  async function writeRunnableStub(filePath: string, body = '#!/usr/bin/env node\nconsole.log("1.0.0")\n') {
    await mkdir(path.dirname(filePath), { recursive: true })
    await writeFile(filePath, body)
    await chmod(filePath, 0o755)
    return filePath
  }

  function createLocalSession(agentId: string, presetId: string) {
    agentService.createAgentWithId(agentId, {
      name: agentId,
      type: 'local',
      model: null,
      localRuntime: { presetId, enabled: true, args: [], env: {} }
    })
    return agentSessionService.create({ agentId, name: agentId, workspace: { type: 'system' } }).id
  }

  async function installCalls(): Promise<string[][]> {
    const log = await readFile(path.join(state.root, 'calls'), 'utf8')
    return log
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
  }

  it('installs the required system Bun before omp', async () => {
    state.name = 'omp'
    state.runtimeAvailable = false
    expect(await new LocalAgentInstallService().install('omp')).toMatchObject({ ok: true })
    expect(await installCalls()).toEqual([
      ['install', '--global', 'bun'],
      ['install', '--global', '@oh-my-pi/pi-coding-agent']
    ])
  })

  it('requires a system package manager to install a missing runtime', async () => {
    state.name = 'omp'
    state.runtimeAvailable = false
    state.manager = ''
    expect(await new LocalAgentInstallService().install('omp')).toMatchObject({
      ok: false,
      reason: 'missing_runtime',
      manager: 'npm'
    })
    expect(fs.existsSync(path.join(state.root, 'calls'))).toBe(false)
  })

  it('reuses managed Bun without installing another system copy for omp', async () => {
    state.name = 'omp'
    state.runtimeAvailable = false
    state.managed.bun = '/managed/bun'
    expect(await new LocalAgentInstallService().install('omp')).toMatchObject({ ok: true })
    expect(await installCalls()).toEqual([['install', '--global', '@oh-my-pi/pi-coding-agent']])
  })

  it('installs the missing native CLI when reusing an Amp adapter', async () => {
    state.name = 'amp-acp'
    await writeRunnableStub(path.join(state.root, state.name))
    expect(await new LocalAgentInstallService().install('amp-acp')).toMatchObject({ ok: true, reused: true })
    expect(await installCalls()).toEqual([['install', '--global', '@ampcode/cli']])
    expect(fs.existsSync(path.join(state.root, 'amp'))).toBe(true)
  })

  it('installs only native Pi because the adapter ships with Cherry', async () => {
    state.name = 'pi-acp'
    expect(await new LocalAgentInstallService().install('pi-acp')).toMatchObject({ ok: true, reused: false })
    expect(await installCalls()).toEqual([['install', '--global', '@earendil-works/pi-coding-agent']])
    expect(fs.existsSync(path.join(state.root, 'pi'))).toBe(true)
    expect(fs.existsSync(path.join(state.root, 'pi-acp'))).toBe(false)
  })

  it('installs the official Antigravity CLI and uses it for ACP even if the old adapter exists', async () => {
    await writeFile(path.join(state.root, 'agy_acp_server.par'), 'adapter')
    const cli = path.join(state.root, 'agy')
    const config: LocalAgentConfiguration = {
      presetId: 'antigravity-acp',
      enabled: true,
      args: [],
      env: {}
    }

    expect(await new LocalAgentInstallService().install('antigravity-acp')).toMatchObject({
      ok: true,
      reused: false,
      path: cli
    })
    expect((await detectLocalAgents()).find(({ presetId }) => presetId === 'antigravity-acp')?.path).toBe(cli)
    expect(await resolveAcpLaunch(config)).toMatchObject({
      installation: { componentId: 'agy', path: cli },
      executable: cli,
      args: ['acp']
    })
    expect(await readFile(path.join(state.root, 'calls'), 'utf8')).toContain(
      process.platform === 'win32'
        ? 'https://antigravity.google/cli/install.ps1'
        : 'https://antigravity.google/cli/install.sh'
    )
  })

  it.each(['system', 'mise'])('reuses the %s native Pi without reinstalling it', async (source) => {
    state.name = 'pi-acp'
    await writeRunnableStub(path.join(state.root, state.name))
    if (source === 'system') await writeRunnableStub(path.join(state.root, 'pi'))
    else state.managed.pi = await writeRunnableStub(path.join(state.root, 'managed-pi'))
    expect(await new LocalAgentInstallService().install('pi-acp')).toMatchObject({ ok: true, reused: true })
    expect(fs.existsSync(path.join(state.root, 'calls'))).toBe(false)
  })

  it('does not report installation success when the Pi installer omits its executable', async () => {
    state.name = 'pi-acp'
    state.env = { SKIP_NATIVE: '1' }
    await writeFile(path.join(state.root, state.name), 'adapter')
    expect(await new LocalAgentInstallService().install('pi-acp')).toMatchObject({ ok: false, reason: 'not_detected' })
    expect(fs.existsSync(path.join(state.root, 'pi'))).toBe(false)
  })

  it('reports a failed system repair when only the old managed Pi remains after installation', async () => {
    state.name = 'pi-acp'
    state.env = { SKIP_NATIVE: '1' }
    state.managed.pi = '/managed/pi'
    expect(await new LocalAgentInstallService().install('pi-acp', undefined, true)).toMatchObject({
      ok: false,
      reason: 'not_detected'
    })
  })

  it('does not install the Pi adapter after its native CLI installation fails', async () => {
    state.name = 'pi-acp'
    state.exit = '1'
    expect(await new LocalAgentInstallService().install('pi-acp')).toMatchObject({ ok: false, reason: 'failed' })
    expect(fs.existsSync(path.join(state.root, 'pi-acp'))).toBe(false)
    expect(await installCalls()).toHaveLength(1)
  })

  it('repairs missing DeepAgents model providers without reinstalling the adapter', async () => {
    state.name = 'deepagents-acp'
    await writeRunnableStub(path.join(state.root, state.name))
    const service = new LocalAgentInstallService()
    expect(await service.install('deepagents')).toMatchObject({ ok: true, reused: true })
    expect(await readFile(path.join(state.root, 'calls'), 'utf8')).toBe(
      '["install","--global","@langchain/anthropic","@langchain/openai"]\n'
    )
    expect(await service.install('deepagents')).toMatchObject({ ok: true, reused: true })
    expect(await installCalls()).toHaveLength(1)
  })

  it.each([
    ['omp', '@oh-my-pi/pi-coding-agent'],
    ['snow', 'snow-ai'],
    ['zcode', 'zcode-acp-server'],
    ['minimax', '@minimax-ai/code']
  ])('installs %s even when the ACP registry is unavailable', async (id, packageName) => {
    state.name = id === 'zcode' ? 'zcode-acp' : id === 'minimax' ? 'mcode' : id
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Registry unavailable')))
    expect(await new LocalAgentInstallService().install(id)).toMatchObject({ ok: true, reused: false })
    expect(await installCalls()).toEqual([['install', '--global', packageName]])
  })

  it('uses a China mirror only for the install and falls back without changing system configuration', async () => {
    state.china = true
    state.env = { FAIL_MIRROR: '1' }
    expect(await new LocalAgentInstallService().install('kilo')).toMatchObject({ ok: true })
    expect(await readFile(path.join(state.root, 'sources'), 'utf8')).toBe('https://registry.npmmirror.com\noriginal\n')
  })

  it('preserves the npm registry from the user configuration', async () => {
    state.china = true
    state.registry = 'https://packages.example.com/'
    expect(await new LocalAgentInstallService().install('kilo')).toMatchObject({ ok: true })
    expect(await readFile(path.join(state.root, 'sources'), 'utf8')).toBe('original\n')
  })

  it('leaves installations outside China on the original source', async () => {
    expect(await new LocalAgentInstallService().install('kilo')).toMatchObject({ ok: true })
    expect(await readFile(path.join(state.root, 'sources'), 'utf8')).toBe('original\n')
  })

  it('falls back through Python mirrors to the original index', async () => {
    state.china = true
    state.name = 'vibe-acp'
    state.env = { FAIL_MIRROR: '1' }
    expect(await new LocalAgentInstallService().install('mistral-vibe')).toMatchObject({ ok: true })
    expect((await readFile(path.join(state.root, 'sources'), 'utf8')).trim().split('\n')).toEqual([
      'https://pypi.tuna.tsinghua.edu.cn/simple',
      'https://mirrors.cloud.tencent.com/pypi/simple',
      'original'
    ])
  })

  it.each(['agent', 'cli'])('installs Hermes through the official script from the %s entry', async (entry) => {
    state.name = 'hermes'
    const service = new LocalAgentInstallService()
    const result = entry === 'agent' ? await service.install('hermes') : await service.installCli({ name: 'hermes' })
    expect(result).toEqual({ ok: true, reused: false, path: path.join(state.root, 'hermes') })
    const calls = await readFile(path.join(state.root, 'calls'), 'utf8')
    expect(calls).toContain('https://hermes-agent.nousresearch.com/install.')
    expect(calls).toContain(process.platform === 'win32' ? '-NonInteractive' : '--non-interactive')
    expect(calls.trim().split('\n')).toHaveLength(1)
    expect(calls).not.toContain('hermes-agent[web]')
  })

  it('reuses an installed Hermes CLI without running the bootstrap or changing its configuration', async () => {
    state.name = 'hermes'
    state.manager = ''
    const executable = await writeRunnableStub(
      path.join(state.root, 'hermes'),
      '#!/usr/bin/env node\n// existing source launcher\nconsole.log("1.0.0")\n'
    )
    expect(await new LocalAgentInstallService().install('hermes')).toEqual({ ok: true, reused: true, path: executable })
    expect(await readFile(executable, 'utf8')).toContain('existing source launcher')
    expect(fs.existsSync(path.join(state.root, 'calls'))).toBe(false)
  })

  it('reports Hermes bootstrap failures without claiming installation succeeded', async () => {
    state.name = 'hermes'
    state.exit = '1'
    expect(await new LocalAgentInstallService().install('hermes')).toMatchObject({ ok: false, reason: 'failed' })
    expect(fs.existsSync(path.join(state.root, 'hermes'))).toBe(false)
  })

  it('rejects Hermes package-version upgrades before invoking an installer', async () => {
    expect(await new LocalAgentInstallService().install('hermes', '0.19.0')).toEqual({
      ok: false,
      reason: 'unsupported'
    })
    expect(fs.existsSync(path.join(state.root, 'calls'))).toBe(false)
  })

  it.each(['env', 'file'])('preserves uv %s configuration', async (source) => {
    state.china = true
    state.name = 'vibe-acp'
    if (source === 'env') state.env = { UV_DEFAULT_INDEX: 'https://packages.example.com/simple' }
    else
      await writeFile(
        application.getPath('external.uv.user_config_file'),
        'index-url = "https://packages.example.com/simple"'
      )
    expect(await new LocalAgentInstallService().install('mistral-vibe')).toMatchObject({ ok: true })
    expect(await readFile(path.join(state.root, 'sources'), 'utf8')).toBe(
      source === 'env' ? 'https://packages.example.com/simple\n' : 'original\n'
    )
  })

  it('installs and detects the latest dsh prerelease', async () => {
    state.name = 'dsh'
    expect(await new LocalAgentInstallService().install('deepseek-harness')).toEqual({
      ok: true,
      reused: false,
      path: path.join(state.root, 'dsh')
    })
    expect(await installCalls()).toEqual([['install', '--global', '--engine-strict', '@deepseek-ai/dsh@latest']])
  })

  // oxlint-disable-next-line native-platform/explicit-tags -- This fixture uses the POSIX npm symlink layout.
  it.skipIf(process.platform === 'win32')('checks, upgrades and removes the installed dsh package', async () => {
    state.name = 'dsh'
    const directory = path.join(state.root, '@deepseek-ai/dsh')
    const executable = path.join(state.root, 'dsh')
    const cli = await writeRunnableStub(path.join(directory, 'cli.js'))
    await writeFile(
      path.join(directory, 'package.json'),
      JSON.stringify({
        name: '@deepseek-ai/dsh',
        version: '0.3.0-rc.4',
        bin: { dsh: 'cli.js' }
      })
    )
    await symlink(cli, executable)
    vi.mocked(fetch).mockResolvedValue(Response.json({ version: '0.3.0-rc.5' }))
    const service = new LocalAgentInstallService()
    expect(await service.getVersion('deepseek-harness', true)).toEqual({
      current: '0.3.0-rc.4',
      latest: '0.3.0-rc.5',
      canUpgrade: true
    })
    expect(fetch).toHaveBeenCalledWith('https://registry.npmjs.org/%40deepseek-ai%2Fdsh/latest', expect.anything())
    expect(await service.install('deepseek-harness', '0.3.0-rc.5')).toMatchObject({ ok: true, reused: false })
    expect(await service.uninstall('deepseek-harness', executable)).toEqual({ ok: true })
    expect(await installCalls()).toEqual([
      ['install', '--global', '--engine-strict', '@deepseek-ai/dsh@0.3.0-rc.5'],
      ['uninstall', '--global', '@deepseek-ai/dsh']
    ])
    expect(fs.existsSync(executable)).toBe(false)
  })

  it.each([
    [
      'deepseek-harness',
      'INSTALL_STDERR',
      'npm error code ETARGET\nnpm error notarget No matching version found for @deepseek-ai/dsh@*'
    ],
    ['deepseek-harness', 'INSTALL_STDOUT', 'npm error code E404'],
    ['mistral-vibe', 'INSTALL_STDERR', 'No solution found when resolving dependencies']
  ])('reports package resolution errors for %s on %s', async (presetId, stream, detail) => {
    state.exit = '1'
    state.env = { [stream]: detail }
    expect(await new LocalAgentInstallService().install(presetId)).toEqual({
      ok: false,
      reason: 'package_resolution',
      detail
    })
  })

  it('rejects a silent dsh --version even when it exits successfully', async () => {
    state.name = 'dsh'
    state.env = { SILENT_STUB: '1' }
    expect(await new LocalAgentInstallService().install('deepseek-harness')).toMatchObject({
      ok: false,
      detail: expect.stringContaining('--version')
    })
  })

  it('replaces a silent dsh instead of reusing it', async () => {
    state.name = 'dsh'
    await writeRunnableStub(path.join(state.root, 'dsh'), '#!/usr/bin/env node\nprocess.exit(0)\n')
    expect(await new LocalAgentInstallService().install('deepseek-harness')).toMatchObject({ ok: true, reused: false })
  })

  it.each([
    ['incompatible_runtime', 'npm error code EBADENGINE\nnpm error engine Unsupported engine'],
    ['failed', 'npm error code EACCES\nnpm error path /opt/E404/lib/node_modules/@deepseek-ai']
  ])('reports %s while preserving npm diagnostics', async (reason, detail) => {
    state.exit = '1'
    state.env = { INSTALL_STDERR: detail }
    expect(await new LocalAgentInstallService().install('deepseek-harness')).toEqual({ ok: false, reason, detail })
  })

  it('reads a system package version without launching the agent and finds a newer release', async () => {
    const directory = path.join(state.root, '@kilocode', 'cli')
    await mkdir(directory, { recursive: true })
    await writeFile(
      path.join(directory, 'package.json'),
      JSON.stringify({ name: '@kilocode/cli', version: '7.7.0', bin: { kilo: 'cli.js' } })
    )
    await writeFile(path.join(directory, 'cli.js'), 'throw new Error("must not execute")')
    await symlink(path.join(directory, 'cli.js'), path.join(state.root, 'kilo'))
    const service = new LocalAgentInstallService()
    expect(await service.getVersion('kilo', false)).toEqual({ current: '7.7.0', canUpgrade: false })
    vi.mocked(fetch).mockImplementation(
      async (url) =>
        ({
          ok: true,
          json: async () =>
            String(url).includes('registry.npmjs.org')
              ? { version: '7.8.1' }
              : {
                  agents: [{ id: 'kilo', distribution: { npx: { package: '@kilocode/cli@7.8.1' } } }]
                }
        }) as Response
    )
    expect(await service.getVersion('kilo', true)).toEqual({ current: '7.7.0', latest: '7.8.1', canUpgrade: true })
    vi.mocked(fetch).mockRejectedValue(new Error('offline'))
    expect(await service.getVersion('kilo', true)).toEqual({ current: '7.7.0', canUpgrade: false })
  })

  it('finds an update for incompatible Copilot without upgrading through a different npm prefix', async () => {
    const directory = path.join(state.root, '@github', 'copilot')
    const executable = path.join(state.root, 'copilot')
    await mkdir(directory, { recursive: true })
    await writeFile(
      path.join(directory, 'package.json'),
      JSON.stringify({ name: '@github/copilot', version: '0.0.348', bin: { copilot: 'index.js' } })
    )
    await writeFile(path.join(directory, 'index.js'), 'throw new Error("must not execute")')
    await symlink(path.join(directory, 'index.js'), executable)
    vi.mocked(fetch).mockImplementation(
      async (url) =>
        ({
          ok: true,
          json: async () =>
            String(url).includes('registry.npmjs.org')
              ? { version: '1.0.116' }
              : { agents: [{ id: 'github-copilot-cli', distribution: { npx: { package: '@github/copilot' } } }] }
        }) as Response
    )
    const service = new LocalAgentInstallService()
    expect((await detectLocalAgents()).find(({ presetId }) => presetId === 'copilot')).toMatchObject({
      source: 'none',
      path: undefined,
      incompatiblePath: executable,
      version: '0.0.348'
    })
    expect(await service.getVersion('copilot', true)).toEqual({
      current: '0.0.348',
      latest: '1.0.116',
      canUpgrade: true
    })
    state.target = path.join(state.root, 'other-npm-root')
    expect(await service.getVersion('copilot', true)).toEqual({
      current: '0.0.348',
      latest: '1.0.116',
      canUpgrade: false
    })
    expect(await service.install('copilot', '1.0.116')).toEqual({ ok: false, reason: 'unsupported' })
  })

  it('upgrades an installed ACP package to the selected version instead of reusing it', async () => {
    const directory = path.join(state.root, '@kilocode', 'cli')
    await mkdir(directory, { recursive: true })
    await writeFile(
      path.join(directory, 'package.json'),
      JSON.stringify({ name: '@kilocode/cli', version: '7.7.0', bin: { kilo: 'cli.js' } })
    )
    await writeFile(path.join(directory, 'cli.js'), 'installed')
    await symlink(path.join(directory, 'cli.js'), path.join(state.root, 'kilo'))
    const service = new LocalAgentInstallService()
    expect(await service.install('kilo', '7.8.1')).toMatchObject({ ok: true, reused: false })
    expect(await readFile(path.join(state.root, 'calls'), 'utf8')).toBe(
      '["install","--global","@kilocode/cli@7.8.1"]\n'
    )
  })

  it('reuses a managed installation without downloading or invoking an installer', async () => {
    state.existing = await writeRunnableStub(path.join(state.root, 'managed-kilo'))
    expect(await new LocalAgentInstallService().install('kilo')).toEqual({
      ok: true,
      reused: true,
      path: state.existing
    })
    expect(fs.existsSync(path.join(state.root, 'calls'))).toBe(false)
  })

  it('installs a system copy alongside an incompatible managed Agent', async () => {
    state.existing = path.join(state.root, 'legacy', 'kilo')
    await mkdir(path.dirname(state.existing))
    await writeFile(state.existing, 'legacy installation')
    expect(await new LocalAgentInstallService().install('kilo', undefined, true)).toMatchObject({
      ok: true,
      reused: false,
      path: path.join(state.root, 'kilo')
    })
    expect(await readFile(state.existing, 'utf8')).toBe('legacy installation')
  })

  it('runs a persistent global install once for concurrent callers and requires rediscovery', async () => {
    const service = new LocalAgentInstallService()
    const results = await Promise.all([service.install('kilo'), service.install('kilo')])
    expect(results).toEqual(Array(2).fill({ ok: true, reused: false, path: path.join(state.root, 'kilo') }))
    expect(await readFile(path.join(state.root, 'calls'), 'utf8')).toBe(
      '["install","--global","@kilocode/cli@7.8.1"]\n'
    )
  })

  it('installs and upgrades native Code Mate CLIs globally without the ACP registry or mise', async () => {
    state.name = 'codex'
    const service = new LocalAgentInstallService()
    expect(await service.installCli({ name: 'codex' })).toEqual({
      ok: true,
      reused: false,
      path: path.join(state.root, 'codex')
    })
    expect(await service.installCli({ name: 'codex', targetVersion: '1.2.3' })).toMatchObject({
      ok: true,
      reused: false
    })
    expect(await readFile(path.join(state.root, 'calls'), 'utf8')).toBe(
      '["install","--global","@openai/codex"]\n["install","--global","@openai/codex@1.2.3"]\n'
    )
    expect(fetch).not.toHaveBeenCalled()
  })

  it('uses the executable found after installation for Codex discovery, chat and model probes', async () => {
    state.name = 'codex'
    const installed = await new LocalAgentInstallService().install('codex')
    const settings = { presetId: 'codex', enabled: true, args: [], env: {} }
    const signal = new AbortController().signal

    expect(installed).toMatchObject({ ok: true, path: path.join(state.root, 'codex') })
    if (!installed.ok) throw new Error('Expected Codex installation to succeed')
    expect((await detectLocalAgents()).find(({ presetId }) => presetId === 'codex')?.path).toBe(installed.path)
    for (const purpose of ['chat', 'models'] as const) {
      const launch = await resolveCodexLaunch(settings, state.root, signal, purpose)
      expect(launch.installation).toMatchObject({ componentId: 'codex', path: installed.path })
    }
  })

  it('rejects unsafe version input before executing a package manager', async () => {
    state.name = 'codex'
    expect(
      await new LocalAgentInstallService().installCli({ name: 'codex', targetVersion: '--prefix=/tmp' })
    ).toMatchObject({ ok: false })
    expect(fs.existsSync(path.join(state.root, 'calls'))).toBe(false)
  })

  it('blocks package managers configured to write to Cherry-managed directories', async () => {
    state.target = path.join(application.getPath('feature.binary.data'), 'npm')
    expect(await new LocalAgentInstallService().install('kilo')).toMatchObject({
      ok: false,
      reason: 'managed_runtime'
    })
    expect(fs.existsSync(path.join(state.root, 'calls'))).toBe(false)
  })

  it('does not report success when the installer fails', async () => {
    state.exit = '1'
    expect(await new LocalAgentInstallService().install('kilo')).toMatchObject({ ok: false, reason: 'failed' })
    expect(fs.existsSync(path.join(state.root, 'kilo'))).toBe(false)
  })

  it('reports missing system prerequisites without silently installing managed runtimes', async () => {
    state.manager = ''
    expect(await new LocalAgentInstallService().install('kilo')).toEqual({
      ok: false,
      reason: 'missing_runtime',
      manager: 'npm'
    })
  })
  // oxlint-disable-next-line native-platform/explicit-tags -- These uninstall fixtures use the POSIX CLI layout.
  it.skipIf(process.platform === 'win32')('uninstalls only the npm package owning the detected CLI', async () => {
    const directory = path.join(state.root, '@kilocode/cli')
    await mkdir(directory, { recursive: true })
    await writeFile(
      path.join(directory, 'package.json'),
      JSON.stringify({ name: '@kilocode/cli', bin: { kilo: 'cli.js' } })
    )
    await writeFile(path.join(directory, 'cli.js'), 'installed')
    await symlink(path.join(directory, 'cli.js'), path.join(state.root, 'kilo'))
    const result = await new LocalAgentInstallService().uninstall('kilo', path.join(state.root, 'kilo'))
    expect(result).toEqual({ ok: true })
    expect(fs.existsSync(directory)).toBe(false)
    expect(fs.existsSync(path.join(state.root, 'kilo'))).toBe(false)
    expect(await readFile(path.join(state.root, 'calls'), 'utf8')).toContain('["uninstall","--global","@kilocode/cli"]')
  })

  // oxlint-disable-next-line native-platform/explicit-tags -- These uninstall fixtures use the POSIX CLI layout.
  it.skipIf(process.platform === 'win32')(
    'removes the globally installed native CLI using its package owner',
    async () => {
      state.name = 'codex'
      const directory = path.join(state.root, '@openai/codex')
      await mkdir(directory, { recursive: true })
      await writeFile(
        path.join(directory, 'package.json'),
        JSON.stringify({ name: '@openai/codex', bin: { codex: 'cli.js' } })
      )
      await writeFile(path.join(directory, 'cli.js'), 'installed')
      const executable = path.join(state.root, 'codex')
      await symlink(path.join(directory, 'cli.js'), executable)
      expect(await new LocalAgentInstallService().uninstallCli('codex', executable)).toEqual({ ok: true })
      expect(fs.existsSync(directory)).toBe(false)
      expect(fs.existsSync(executable)).toBe(false)
      expect(await readFile(path.join(state.root, 'calls'), 'utf8')).toBe('["uninstall","--global","@openai/codex"]\n')
    }
  )

  it('preserves commands whose installation owner cannot be verified', async () => {
    await writeFile(path.join(state.root, 'kilo'), 'manual installation')
    expect(await new LocalAgentInstallService().uninstall('kilo', path.join(state.root, 'kilo'))).toEqual({
      ok: false,
      reason: 'unsupported'
    })
    expect(await readFile(path.join(state.root, 'kilo'), 'utf8')).toBe('manual installation')
    expect(fs.existsSync(path.join(state.root, 'calls'))).toBe(false)
  })

  // oxlint-disable-next-line native-platform/explicit-tags -- These uninstall fixtures use the POSIX CLI layout.
  it.skipIf(process.platform === 'win32')(
    'still removes a receipt-verified legacy Hermes uv installation',
    async () => {
      state.name = 'hermes'
      const directory = path.join(state.root, 'hermes-agent')
      await mkdir(path.join(directory, 'bin'), { recursive: true })
      await writeFile(path.join(directory, 'bin/hermes'), 'legacy CLI')
      const executable = path.join(state.root, 'hermes')
      await symlink(path.join(directory, 'bin/hermes'), executable)
      await writeFile(
        path.join(directory, 'uv-receipt.toml'),
        `[tool]\nentrypoints = [{ name = "hermes", install-path = ${JSON.stringify(executable)} }]\n`
      )
      expect(await new LocalAgentInstallService().uninstall('hermes', executable)).toEqual({ ok: true })
      expect(fs.existsSync(executable)).toBe(false)
      expect(fs.existsSync(directory)).toBe(false)
      expect(await readFile(path.join(state.root, 'calls'), 'utf8')).toBe('["tool","uninstall","hermes-agent"]\n')
    }
  )

  // oxlint-disable-next-line native-platform/explicit-tags -- These uninstall fixtures use the POSIX CLI layout.
  it.skipIf(process.platform === 'win32').each([false, true])(
    'uninstalls Trae and only its owned aliases (versioned=%s)',
    async (versioned) => {
      state.name = 'traecli'
      state.env.TRAECLI_INSTALL_DIR = state.root
      const installation = path.join(state.root, 'external.trae.installation')
      const release = path.join(installation, 'releases', '0.214.1')
      await mkdir(release, { recursive: true })
      const binary = path.join(versioned ? release : state.root, 'traex')
      await writeFile(binary, '#!/usr/bin/env node\nconsole.log("TRAE CLI")\n')
      await chmod(binary, 0o755)
      if (versioned) {
        await writeFile(
          path.join(release, 'trae-installation.json'),
          JSON.stringify({ channel: 'tob', auto_update: false })
        )
        await symlink(release, path.join(installation, 'current'))
        await symlink(path.join(installation, 'current', 'traex'), path.join(state.root, 'traex'))
      }
      for (const name of ['traecli', 'ta', 'trae-cli'])
        await symlink(path.join(state.root, 'traex'), path.join(state.root, name))
      await writeFile(path.join(state.root, 'coco'), 'unrelated command')
      await writeFile(path.join(installation, 'user-config'), 'preserve')
      expect(await new LocalAgentInstallService().uninstall('trae', path.join(state.root, 'traecli'))).toEqual({
        ok: true
      })
      for (const name of ['traecli', 'traex', 'ta', 'trae-cli'])
        expect(fs.existsSync(path.join(state.root, name))).toBe(false)
      expect(await readFile(path.join(state.root, 'coco'), 'utf8')).toBe('unrelated command')
      expect(await readFile(path.join(installation, 'user-config'), 'utf8')).toBe('preserve')
      if (versioned) expect(fs.existsSync(release)).toBe(false)
    }
  )

  it('uses the Hermes source uninstaller while preserving user data', async () => {
    state.name = 'hermes'
    const executable = path.join(state.root, 'hermes')
    const config = path.join(state.root, 'config.yaml')
    await writeFile(config, 'model: existing-model')
    await writeFile(
      executable,
      `#!/usr/bin/env node
const fs = require('fs');
if (process.argv.includes('--help')) process.stdout.write('hermes uninstall --yes --full');
else if (JSON.stringify(process.argv.slice(2)) === '["uninstall","--yes"]') fs.unlinkSync(__filename);
else process.exit(1);
`
    )
    await chmod(executable, 0o755)
    expect(await new LocalAgentInstallService().uninstall('hermes', executable)).toEqual({ ok: true })
    expect(fs.existsSync(executable)).toBe(false)
    expect(await readFile(config, 'utf8')).toBe('model: existing-model')
  })

  it('preserves sessions, Dashboard and user data when a Hermes source install cannot be uninstalled', async () => {
    state.name = 'hermes'
    const sessionId = createLocalSession('hermes-source', 'hermes')
    state.openSessions = [sessionId]
    let dashboardRunning = true
    MockApplicationUtils.setService('HermesDashboardService', {
      stop: async () => {
        dashboardRunning = false
      }
    })
    const executable = path.join(state.root, 'hermes')
    const config = path.join(state.root, 'config.yaml')
    await writeFile(executable, 'source launcher')
    await writeFile(config, 'model: existing-model')
    expect(await new LocalAgentInstallService().uninstall('hermes', executable)).toEqual({
      ok: false,
      reason: 'unsupported'
    })
    expect(await readFile(executable, 'utf8')).toBe('source launcher')
    expect(await readFile(config, 'utf8')).toBe('model: existing-model')
    expect(state.openSessions).toEqual([sessionId])
    expect(dashboardRunning).toBe(true)
  })

  // oxlint-disable-next-line native-platform/explicit-tags -- These uninstall fixtures use the POSIX CLI layout.
  it.skipIf(process.platform === 'win32')(
    'preserves the OpenClaw installation when its Gateway cannot be safely stopped',
    async () => {
      state.name = 'openclaw'
      const executable = await npmEntry('openclaw', 'openclaw')
      MockApplicationUtils.setService('OpenClawService', {
        stopGateway: async () => ({ success: false, message: 'external Gateway' })
      })
      expect(await new LocalAgentInstallService().uninstall('openclaw', executable)).toEqual({
        ok: false,
        reason: 'busy'
      })
      expect(await readFile(executable, 'utf8')).toBe('installed')
      expect(fs.existsSync(path.join(state.root, 'calls'))).toBe(false)
    }
  )

  it('refuses to remove a different installation than the one confirmed', async () => {
    await writeFile(path.join(state.root, 'kilo'), 'keep')
    expect(await new LocalAgentInstallService().uninstall('kilo', '/old/kilo')).toEqual({
      ok: false,
      reason: 'changed'
    })
    expect(await readFile(path.join(state.root, 'kilo'), 'utf8')).toBe('keep')
  })

  it('blocks removal during an active agent session', async () => {
    state.openSessions = [createLocalSession('busy-kilo', 'kilo')]
    state.busy = true
    state.existing = path.join(state.root, 'managed-kilo')
    await writeFile(state.existing, 'keep')
    expect(await new LocalAgentInstallService().uninstall('kilo', state.existing)).toEqual({
      ok: false,
      reason: 'busy'
    })
    expect(await readFile(state.existing, 'utf8')).toBe('keep')
    expect(state.openSessions).toHaveLength(1)
  })

  it('closes only sessions using the uninstalled preset, even if their Agent switched providers', async () => {
    const matching = createLocalSession('matching-kilo', 'kilo')
    const other = createLocalSession('other-agent', 'opencode')
    state.liveSessions[matching] = agentService.getAgent('matching-kilo')!.localRuntime!
    const providerId = agentService.getAgent('other-agent')!.localRuntime!.providerId
    agentService.updateAgent('matching-kilo', { localRuntime: { providerId } })
    const additional = agentSessionService.create({
      agentId: 'matching-kilo',
      name: 'second Kilo session',
      workspace: { type: 'system' }
    }).id
    state.openSessions = [matching, other, additional]
    state.existing = path.join(state.root, 'managed-kilo')
    await writeFile(state.existing, 'managed')

    expect(await new LocalAgentInstallService().uninstall('kilo', state.existing)).toEqual({ ok: true })
    expect(state.openSessions).toEqual([other, additional])
    expect(agentSessionService.listIdsByAgent('matching-kilo')).toHaveLength(2)
  })

  // oxlint-disable-next-line native-platform/explicit-tags -- These uninstall fixtures use the POSIX CLI layout.
  it.skipIf(process.platform === 'win32')('matches an adapter when uninstalling its native terminal CLI', async () => {
    state.name = 'pi'
    const matching = createLocalSession('matching-pi', 'pi-acp')
    const other = createLocalSession('other-agent', 'opencode')
    state.openSessions = [matching, other]
    const directory = path.join(state.root, '@earendil-works/pi-coding-agent')
    await mkdir(directory, { recursive: true })
    await writeFile(
      path.join(directory, 'package.json'),
      JSON.stringify({ name: '@earendil-works/pi-coding-agent', bin: { pi: 'cli.js' } })
    )
    await writeFile(path.join(directory, 'cli.js'), 'installed')
    const executable = path.join(state.root, 'pi')
    await symlink(path.join(directory, 'cli.js'), executable)

    expect(await new LocalAgentInstallService().uninstallCli('pi', executable)).toEqual({ ok: true })
    expect(state.openSessions).toEqual([other])
    expect(fs.existsSync(directory)).toBe(false)
  })

  // oxlint-disable-next-line native-platform/explicit-tags -- These uninstall fixtures use the POSIX CLI layout.
  it.skipIf(process.platform === 'win32')('removes both Amp components when uninstalling the adapter', async () => {
    const adapter = await npmEntry('amp-acp', 'amp-acp')
    const cli = await npmEntry('amp', '@ampcode/cli')
    const result = await new LocalAgentInstallService().uninstall('amp-acp', adapter)
    expect(result).toEqual({ ok: true })
    expect(fs.existsSync(adapter)).toBe(false)
    expect(fs.existsSync(cli)).toBe(false)
    expect(fs.existsSync(path.join(state.target, '@ampcode/cli'))).toBe(false)
  })

  // oxlint-disable-next-line native-platform/explicit-tags -- These uninstall fixtures use the POSIX CLI layout.
  it.skipIf(process.platform === 'win32')(
    'retains all components when native CLI ownership cannot be verified',
    async () => {
      const adapter = await npmEntry('amp-acp', 'amp-acp')
      await writeFile(path.join(state.root, 'amp'), 'manual CLI')
      expect(await new LocalAgentInstallService().uninstall('amp-acp', adapter)).toMatchObject({
        ok: false,
        reason: 'unsupported'
      })
      expect(fs.existsSync(adapter)).toBe(true)
      expect(await readFile(path.join(state.root, 'amp'), 'utf8')).toBe('manual CLI')
      expect(fs.existsSync(path.join(state.root, 'calls'))).toBe(false)
    }
  )

  // oxlint-disable-next-line native-platform/explicit-tags -- These uninstall fixtures use the POSIX CLI layout.
  it.skipIf(process.platform === 'win32').each(['KEEP_PACKAGE', 'KEEP_PACKAGE_FILES'])(
    'reports partial removal when a successful package command leaves files behind (%s)',
    async (retention) => {
      const adapter = await npmEntry('amp-acp', 'amp-acp')
      const cli = await npmEntry('amp', '@ampcode/cli')
      state.env[retention] = '@ampcode/cli'
      expect(await new LocalAgentInstallService().uninstall('amp-acp', adapter)).toMatchObject({
        ok: false,
        reason: 'partial',
        removed: ['amp-acp'],
        remaining: ['amp']
      })
      expect(fs.existsSync(adapter)).toBe(false)
      expect(fs.existsSync(cli)).toBe(retention === 'KEEP_PACKAGE')
      expect(fs.existsSync(path.join(state.target, '@ampcode/cli'))).toBe(true)
    }
  )

  // oxlint-disable-next-line native-platform/explicit-tags -- These uninstall fixtures use the POSIX CLI layout.
  it.skipIf(process.platform === 'win32')(
    'rejects a changed component list before deleting any confirmed installation',
    async () => {
      const adapter = await npmEntry('amp-acp', 'amp-acp')
      const service = new LocalAgentInstallService()
      const components = await service.getUninstallComponents('amp-acp', adapter)
      expect(components).toEqual([{ executable: 'amp-acp', path: adapter }])
      const cli = await npmEntry('amp', '@ampcode/cli')
      expect(await service.uninstall('amp-acp', adapter, components)).toEqual({ ok: false, reason: 'changed' })
      expect(fs.existsSync(adapter)).toBe(true)
      expect(fs.existsSync(cli)).toBe(true)
      expect(fs.existsSync(path.join(state.target, '@ampcode/cli'))).toBe(true)
    }
  )

  // oxlint-disable-next-line native-platform/explicit-tags -- These uninstall fixtures use the POSIX CLI layout.
  it.skipIf(process.platform === 'win32')(
    'removes the verified Antigravity CLI and preserves its configuration and unrelated binaries',
    async () => {
      vi.mocked(application.getPath).mockImplementation((key, file) => {
        const directory = key === 'sys.home' || key === 'external.acp.bin' ? state.root : path.join(state.root, key)
        return key === 'external.antigravity.cli.file'
          ? path.join(state.root, 'agy')
          : file
            ? path.join(directory, file)
            : directory
      })
      const adapter = path.join(state.root, 'agy_acp_server.par')
      await writeFile(adapter, 'adapter')
      const cli = path.join(state.root, 'agy')
      await writeFile(
        cli,
        '#!/usr/bin/env node\nif (process.argv.includes("--version")) process.stdout.write("1.5.0"); else process.stderr.write("Usage of agy:")\n'
      )
      await chmod(cli, 0o755)
      const config = path.join(state.root, 'settings.json')
      await writeFile(config, '{"keep":true}')
      const service = new LocalAgentInstallService()
      expect(await service.getUninstallComponents('antigravity-acp', cli)).toEqual([{ executable: 'agy', path: cli }])
      expect(await service.uninstall('antigravity-acp', cli)).toEqual({ ok: true })
      expect(fs.existsSync(adapter)).toBe(true)
      expect(fs.existsSync(cli)).toBe(false)
      expect(await readFile(config, 'utf8')).toBe('{"keep":true}')
    }
  )

  // oxlint-disable-next-line native-platform/explicit-tags -- These uninstall fixtures use the POSIX CLI layout.
  it.skipIf(process.platform === 'win32').each([
    ['kiro', 'kiro-cli', false],
    ['kiro', 'kiro-cli', true],
    ['maki', 'maki', false],
    ['maki', 'maki', true]
  ] as const)(
    'removes only the verified standalone %s binary (%s, symlink=%s)',
    async (presetId, executable, linked) => {
      vi.mocked(application.getPath).mockImplementation((key, file) => {
        const directory = key === 'sys.home' || key === 'external.acp.bin' ? state.root : path.join(state.root, key)
        return file ? path.join(directory, file) : directory
      })
      const binary = path.join(state.root, linked ? `foreign-${presetId}` : executable)
      await writeFile(binary, `#!/usr/bin/env node\nconsole.log("${executable} 3.0.0")\n`)
      await chmod(binary, 0o755)
      const entry = path.join(state.root, executable)
      if (linked) await symlink(binary, entry)
      expect(await new LocalAgentInstallService().uninstall(presetId, entry)).toEqual(
        linked ? { ok: false, reason: 'unsupported' } : { ok: true }
      )
      expect(fs.existsSync(binary)).toBe(linked)
    }
  )

  async function npmEntry(executable: string, name: string) {
    state.target = path.join(state.root, 'node_modules')
    const directory = path.join(state.target, name)
    await mkdir(directory, { recursive: true })
    await writeFile(path.join(directory, 'package.json'), JSON.stringify({ name, bin: { [executable]: 'cli.js' } }))
    await writeFile(path.join(directory, 'cli.js'), 'installed')
    const entry = path.join(state.root, executable)
    await symlink(path.join(directory, 'cli.js'), entry)
    return entry
  }

  it('serializes removal against pending installation', async () => {
    const service = new LocalAgentInstallService()
    const installing = service.install('kilo')
    expect(await service.uninstall('kilo', path.join(state.root, 'kilo'))).toEqual({ ok: false, reason: 'busy' })
    expect(await installing).toMatchObject({ ok: true })
  })
  it('removes a CodeMate installation through its existing manager', async () => {
    state.existing = path.join(state.root, 'managed-kilo')
    await writeFile(state.existing, 'managed')
    const command = state.existing
    expect(await new LocalAgentInstallService().uninstall('kilo', command)).toEqual({ ok: true })
    expect(fs.existsSync(command)).toBe(false)
    expect(fs.existsSync(path.join(state.root, 'calls'))).toBe(false)
  })

  it('preserves a CodeMate installation when its manager blocks cleanup', async () => {
    state.existing = path.join(state.root, 'managed-kilo')
    state.removeBlocked = true
    await writeFile(state.existing, 'managed')
    expect(await new LocalAgentInstallService().uninstall('kilo', state.existing)).toMatchObject({
      ok: false,
      reason: 'failed'
    })
    expect(await readFile(state.existing, 'utf8')).toBe('managed')
  })

  it.each([
    ['claude', 'claude'],
    ['antigravity-acp', 'agy']
  ] as const)(
    'rejects %s installation when the resulting binary fails --version verification',
    async (presetId, binName) => {
      state.name = binName
      state.env = { BROKEN_STUB: '1' }
      const result = await new LocalAgentInstallService().install(presetId)
      expect(result).toMatchObject({
        ok: false,
        reason: 'failed',
        detail: expect.stringContaining('--version')
      })
    }
  )

  it('reinstalls instead of reusing an existing broken placeholder executable', async () => {
    state.name = 'claude'
    await writeFile(path.join(state.root, 'claude'), 'x'.repeat(500))
    const result = await new LocalAgentInstallService().install('claude')
    expect(result).toEqual({
      ok: true,
      reused: false,
      path: path.join(state.root, 'claude')
    })
    expect(await installCalls()).toEqual([['install', '--global', '@anthropic-ai/claude-code']])
  })

  it.each(['codebuddy-code', 'antigravity-acp'] as const)(
    'forwards Cherry Studio active proxy env to %s installer when shell env lacks a proxy',
    async (presetId) => {
      state.name = presetId === 'antigravity-acp' ? 'agy' : 'codebuddy'
      vi.stubEnv('HTTP_PROXY', 'http://127.0.0.1:7890')
      vi.stubEnv('HTTPS_PROXY', 'http://127.0.0.1:7890')
      vi.stubEnv('NO_PROXY', 'localhost,127.0.0.1')
      vi.stubEnv('CHERRY_STUDIO_NODE_PROXY_RULES', 'http://127.0.0.1:7890')
      try {
        expect(await new LocalAgentInstallService().install(presetId)).toMatchObject({ ok: true })
      } finally {
        vi.unstubAllEnvs()
      }
      const proxyLogs = (await readFile(path.join(state.root, 'proxy-env'), 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
      expect(proxyLogs.at(-1)).toEqual({
        HTTP_PROXY: 'http://127.0.0.1:7890',
        HTTPS_PROXY: 'http://127.0.0.1:7890',
        NO_PROXY: 'localhost,127.0.0.1'
      })
    }
  )

  it('preserves explicit shell proxy variables over app proxy env', () => {
    const merged = mergeInstallProxyEnv(
      { PATH: '/usr/bin', HTTPS_PROXY: 'http://shell-proxy:8080' },
      { HTTP_PROXY: 'http://app-proxy:7890', HTTPS_PROXY: 'http://app-proxy:7890' }
    )
    expect(merged).toEqual({ PATH: '/usr/bin', HTTPS_PROXY: 'http://shell-proxy:8080' })
  })

  it('drops npm warn/WARN cleanup noise when npm error/ERR! lines are present and keeps other errors intact', () => {
    const noisyNpmFailure = [
      'npm warn cleanup Failed to remove some directories [',
      "npm warn cleanup   [Error: EPERM: operation not permitted, rmdir 'C:\\\\Users\\\\demo\\\\@tencent-ai']",
      'npm warn cleanup ]',
      'npm error code ECONNRESET',
      'npm error syscall read',
      'npm error network request failed'
    ].join('\n')
    const formatted = formatInstallErrorDetail(noisyNpmFailure)
    expect(formatted).not.toContain('npm warn cleanup')
    expect(formatted).toContain('npm error code ECONNRESET')

    const legacyNpmFailure = [
      'npm WARN cleanup Failed to remove some directories [',
      'npm WARN cleanup   [Error: EPERM]',
      'npm WARN cleanup ]',
      'npm ERR! code ECONNRESET',
      'npm ERR! network request failed'
    ].join('\n')
    const legacyFormatted = formatInstallErrorDetail(legacyNpmFailure)
    expect(legacyFormatted).not.toContain('npm WARN cleanup')
    expect(legacyFormatted).toContain('npm ERR! code ECONNRESET')

    expect(formatInstallErrorDetail('npm warn cleanup only\nplain failure')).toContain('npm warn cleanup only')
    expect(formatInstallErrorDetail('npm WARN cleanup only\nplain failure')).toContain('npm WARN cleanup only')
  })

  it('does not start a truncated install error detail on a lone low surrogate', async () => {
    const suffix = 'y'.repeat(1999)
    const stderr = `npm error EACCES 🍎${suffix}`
    expect(formatInstallErrorDetail(stderr)).toBe(suffix)
    state.exit = '1'
    state.env = { INSTALL_STDERR: stderr }
    expect(await new LocalAgentInstallService().install('deepseek-harness')).toEqual({
      ok: false,
      reason: 'failed',
      detail: suffix
    })
  })

  it('replaces mixed-case empty shell proxy keys when app proxy provides both casings', () => {
    const merged = mergeInstallProxyEnv(
      { PATH: '/usr/bin', Http_Proxy: '' },
      { HTTP_PROXY: 'http://127.0.0.1:7890', http_proxy: 'http://127.0.0.1:7890' }
    )
    expect(merged).toEqual({
      PATH: '/usr/bin',
      HTTP_PROXY: 'http://127.0.0.1:7890',
      http_proxy: 'http://127.0.0.1:7890'
    })
  })

  it('preserves shell NO_PROXY exemptions when filling in app proxy endpoints', () => {
    const merged = mergeInstallProxyEnv(
      { PATH: '/usr/bin', NO_PROXY: 'mirror.example.test' },
      {
        HTTP_PROXY: 'http://127.0.0.1:7890',
        NO_PROXY: 'localhost,127.0.0.1',
        no_proxy: 'localhost,127.0.0.1'
      }
    )
    expect(merged).toEqual({
      PATH: '/usr/bin',
      HTTP_PROXY: 'http://127.0.0.1:7890',
      NO_PROXY: 'mirror.example.test,localhost,127.0.0.1',
      no_proxy: 'mirror.example.test,localhost,127.0.0.1'
    })
  })

  it('keeps a wildcard bypass from overriding a conflicting shell value', () => {
    expect(
      mergeInstallProxyEnv(
        { NO_PROXY: '*', no_proxy: 'mirror.example.test' },
        { HTTPS_PROXY: 'http://127.0.0.1:7890', NO_PROXY: 'localhost', no_proxy: 'localhost' }
      )
    ).toEqual({
      HTTPS_PROXY: 'http://127.0.0.1:7890',
      NO_PROXY: '*',
      no_proxy: 'mirror.example.test,localhost'
    })
  })

  // oxlint-disable-next-line native-platform/explicit-tags -- Shebang lookup via /usr/bin/env bun tests POSIX runtime PATH resolution.
  it.skipIf(process.platform === 'win32')(
    'verifies Oh My Pi with Cherry-managed Bun even when Bun is absent from login-shell PATH',
    async () => {
      state.name = 'omp'
      state.runtimeAvailable = false
      const shellBin = path.join(state.root, 'shell-bin')
      await mkdir(shellBin, { recursive: true })
      await symlink(process.execPath, path.join(shellBin, 'node'))
      const managedBun = await writeRunnableStub(path.join(state.root, 'managed-bun-dir', 'bun'))
      state.managed.bun = managedBun
      state.env = {
        PATH: `${shellBin}:/usr/bin:/bin`,
        INSTALL_SHEBANG: '#!/usr/bin/env bun'
      }
      const result = await new LocalAgentInstallService().install('omp')
      expect(result).toEqual({
        ok: true,
        reused: false,
        path: path.join(state.root, 'omp')
      })
    }
  )

  it('surfaces manual recovery guidance when a pre-existing broken Antigravity CLI is not replaced by the script', async () => {
    state.name = 'agy'
    state.env = { SKIP_NATIVE: '1' }
    const existingPath = path.join(state.root, 'agy')
    await writeFile(existingPath, 'broken placeholder')
    const result = await new LocalAgentInstallService().install('antigravity-acp')
    expect(result).toMatchObject({
      ok: false,
      reason: 'failed',
      detail: expect.stringContaining(existingPath)
    })
    if (result.ok) throw new Error('Expected failure')
    expect(result.detail).toContain('--version')
  })

  it('preserves vendor recovery guidance when the skipped Antigravity file cannot be discovered', async () => {
    state.name = 'agy'
    const vendorBin = path.join(state.root, 'vendor-bin')
    const existingPath = path.join(vendorBin, 'agy')
    await mkdir(vendorBin)
    await writeFile(existingPath, 'broken placeholder')
    state.env = {
      SKIP_NATIVE: '1',
      VENDOR_NOTICE: 'Antigravity skipped its existing file. Delete the binary first: ' + existingPath
    }

    expect(await new LocalAgentInstallService().install('antigravity-acp')).toMatchObject({
      ok: false,
      reason: 'not_detected',
      detail: state.env.VENDOR_NOTICE
    })
    expect(await readFile(existingPath, 'utf8')).toBe('broken placeholder')
  })

  it('repairs truncated managed DSH through BinaryManager on Code Install (#19313)', async () => {
    // The Code page Install action for deepseek-harness owns recovery of a
    // truncated managed install (missing dsh-scope). It must delegate to the
    // managed path with its 30-min budget and peer-gated clean reinstall,
    // not a system npm install that cannot see the managed tree.
    // Delegation requires a proven `broken` snapshot: first-time installs
    // (`absent`) stay on the system installer.
    const binaryManager = application.get('BinaryManager') as any
    const getToolSnapshots = vi.fn(async (names: string[]) => {
      const base = await binaryManager.getToolSnapshots(names)
      // Truncated tree: no runnable shim (source none) but proof of a broken
      // managed install. After repair, the managed shim satisfies detection.
      if (names.includes('dsh') && !state.managed.dsh) {
        return {
          ...base,
          dsh: { name: 'dsh', availability: { source: 'none' }, application: { status: 'broken' } }
        }
      }
      return base
    })
    const installByName = vi.fn(async ({ name }: { name: string }) => {
      expect(name).toBe('dsh')
      state.managed.dsh = '/managed/dsh'
    })
    MockApplicationUtils.setService('BinaryManager', { ...binaryManager, getToolSnapshots, installByName })
    const result = await new LocalAgentInstallService().install('deepseek-harness')
    expect(installByName).toHaveBeenCalledWith({ name: 'dsh' })
    expect(result).toMatchObject({ ok: true, reused: false, path: '/managed/dsh' })
    expect(fs.existsSync(path.join(state.root, 'calls'))).toBe(false)
  })

  it('keeps first-time DSH installs on the system installer, not managed mise (#19313)', async () => {
    // No DSH anywhere (`absent`, source `none`) must not create a
    // Cherry-managed mise copy: the Code CLI system-install contract requires
    // `dsh` on the user's shell PATH.
    state.name = 'dsh'
    const binaryManager = application.get('BinaryManager') as any
    const installByName = vi.fn(async () => {
      throw new Error('managed repair must not run for first-time installs')
    })
    const getToolSnapshots = vi.fn(async (names: string[]) => {
      const base = await binaryManager.getToolSnapshots(names)
      if (names.includes('dsh')) {
        // Preserve the filesystem-probed availability (none before install,
        // system after) while proving no broken managed tree exists.
        return {
          ...base,
          dsh: { ...base.dsh, name: 'dsh', application: { status: 'absent' } }
        }
      }
      return base
    })
    MockApplicationUtils.setService('BinaryManager', { ...binaryManager, getToolSnapshots, installByName })
    const result = await new LocalAgentInstallService().install('deepseek-harness')
    expect(installByName).not.toHaveBeenCalled()
    expect(result).toMatchObject({ ok: true, reused: false })
    const calls = await installCalls()
    expect(calls).toEqual([['install', '--global', '--engine-strict', '@deepseek-ai/dsh@latest']])
  })

  it('installs DSH globally through installCli even when a managed copy is broken (#19313)', async () => {
    // installCli is the global-install entry (cli_install tool / CodeCliService):
    // a broken managed tree must not route it through BinaryManager's managed
    // repair, which would report success without installing DSH on the user's
    // PATH. The Code page Install action (install()) owns the managed repair.
    state.name = 'dsh'
    const binaryManager = application.get('BinaryManager') as any
    const installByName = vi.fn(async () => {
      throw new Error('managed repair must not run for global installCli requests')
    })
    const getToolSnapshots = vi.fn(async (names: string[]) => {
      const base = await binaryManager.getToolSnapshots(names)
      if (names.includes('dsh')) {
        // Preserve the filesystem-probed availability (none before install,
        // system after) while proving a broken managed tree exists.
        return {
          ...base,
          dsh: { ...base.dsh, name: 'dsh', application: { status: 'broken' } }
        }
      }
      return base
    })
    MockApplicationUtils.setService('BinaryManager', { ...binaryManager, getToolSnapshots, installByName })
    const result = await new LocalAgentInstallService().installCli({ name: 'dsh' })
    expect(installByName).not.toHaveBeenCalled()
    expect(result).toMatchObject({ ok: true, reused: false })
    const calls = await installCalls()
    expect(calls).toEqual([['install', '--global', '--engine-strict', '@deepseek-ai/dsh@latest']])
  })

  it('keeps npm-owned system DSH upgrades on the system path, not managed (#19313)', async () => {
    // With an npm-owned system DSH and a newer published version, Code Upgrade
    // passes an explicit target. BinaryManager rejects that target when no
    // managed copy exists, and would otherwise update a shadow managed copy
    // while detection still prefers the unchanged system executable.
    state.name = 'dsh'
    state.target = path.join(state.root, 'node_modules')
    const directory = path.join(state.target, '@deepseek-ai', 'dsh')
    await mkdir(directory, { recursive: true })
    await writeFile(
      path.join(directory, 'package.json'),
      JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.2.0', bin: { dsh: 'bin.js' } })
    )
    await writeFile(path.join(directory, 'bin.js'), 'installed')
    await symlink(path.join(directory, 'bin.js'), path.join(state.root, 'dsh'))
    const binaryManager = application.get('BinaryManager') as any
    const installByName = vi.fn(async () => {
      throw new Error('managed repair must not run for system-owned upgrades')
    })
    const getToolSnapshots = vi.fn(async (names: string[]) => {
      const base = await binaryManager.getToolSnapshots(names)
      if (names.includes('dsh')) {
        // Broken managed tree lingers behind the usable system copy: the
        // upgrade must still use the ownership-checked system npm path.
        return {
          ...base,
          dsh: {
            name: 'dsh',
            availability: { source: 'system', path: path.join(state.root, 'dsh') },
            application: { status: 'broken' }
          }
        }
      }
      return base
    })
    MockApplicationUtils.setService('BinaryManager', { ...binaryManager, getToolSnapshots, installByName })
    const result = await new LocalAgentInstallService().install('deepseek-harness', '0.2.1')
    expect(installByName).not.toHaveBeenCalled()
    expect(result).toMatchObject({ ok: true, reused: false })
    const calls = await installCalls()
    expect(calls).toEqual([['install', '--global', '--engine-strict', '@deepseek-ai/dsh@0.2.1']])
  })

  it('gives npm-owned system DSH upgrades the extended budget on both registry attempts (#19313)', async () => {
    // The Code-page Upgrade path for an npm-owned system copy runs the same
    // `npm install --global @deepseek-ai/dsh@<version>` shape as a fresh
    // system install, so runPackageUpgrade must carry the 30-minute DSH
    // budget on the regional-mirror and official-registry attempts (not the
    // shared 3/15-minute budgets) plus deterministic peer resolution.
    state.name = 'dsh'
    state.china = true
    state.env = { FAIL_MIRROR: '1' }
    state.target = path.join(state.root, 'node_modules')
    const directory = path.join(state.target, '@deepseek-ai', 'dsh')
    await mkdir(directory, { recursive: true })
    await writeFile(
      path.join(directory, 'package.json'),
      JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.2.0', bin: { dsh: 'bin.js' } })
    )
    await writeFile(path.join(directory, 'bin.js'), 'installed')
    await symlink(path.join(directory, 'bin.js'), path.join(state.root, 'dsh'))
    const binaryManager = application.get('BinaryManager') as any
    const installByName = vi.fn(async () => {
      throw new Error('managed repair must not run for system-owned upgrades')
    })
    const getToolSnapshots = vi.fn(async (names: string[]) => {
      const base = await binaryManager.getToolSnapshots(names)
      if (names.includes('dsh')) {
        return {
          ...base,
          dsh: {
            name: 'dsh',
            availability: { source: 'system', path: path.join(state.root, 'dsh') },
            application: { status: 'broken' }
          }
        }
      }
      return base
    })
    MockApplicationUtils.setService('BinaryManager', { ...binaryManager, getToolSnapshots, installByName })
    const service = new LocalAgentInstallService()
    const installTimeouts: (number | undefined)[] = []
    const installEnvs: Record<string, string>[] = []
    const run = (service as any).run.bind(service)
    vi.spyOn(service as any, 'run').mockImplementation(async (...args: any[]) => {
      if (args[1]?.[0] === 'install') {
        installTimeouts.push(args[3])
        installEnvs.push(args[2])
      }
      return run(...args)
    })
    const result = await service.install('deepseek-harness', '0.2.1')
    expect(installByName).not.toHaveBeenCalled()
    expect(result).toMatchObject({ ok: true, reused: false })
    expect(installTimeouts).toEqual([30 * 60_000, 30 * 60_000])
    expect(installEnvs.map((env) => env.NPM_CONFIG_LEGACY_PEER_DEPS)).toEqual(['false', 'false'])
    expect(await installCalls()).toEqual([['install', '--global', '--engine-strict', '@deepseek-ai/dsh@0.2.1']])
  })

  it('preserves unsupported when system DSH ownership cannot be verified (#19313)', async () => {
    // When the npm ownership probe fails, repairing managed and returning the
    // unchanged system executable would misreport success. The targeted
    // upgrade must preserve unsupported instead.
    state.name = 'dsh'
    await writeRunnableStub(path.join(state.root, 'dsh'))
    const binaryManager = application.get('BinaryManager') as any
    const installByName = vi.fn(async () => {
      throw new Error('managed repair must not run when ownership is unknown')
    })
    const getToolSnapshots = vi.fn(async (names: string[]) => {
      const base = await binaryManager.getToolSnapshots(names)
      if (names.includes('dsh')) {
        return {
          ...base,
          dsh: {
            name: 'dsh',
            availability: { source: 'system', path: path.join(state.root, 'dsh') },
            application: { status: 'broken' }
          }
        }
      }
      return base
    })
    MockApplicationUtils.setService('BinaryManager', { ...binaryManager, getToolSnapshots, installByName })
    // Fail the real `npm root --global` subprocess instead of mocking
    // resolveUpgradePlan: a swallowed probe failure must not be treated as
    // conclusive non-ownership that authorizes the managed repair.
    state.env.FAIL_ROOT = '1'
    const result = await new LocalAgentInstallService().install('deepseek-harness', '0.2.1')
    expect(installByName).not.toHaveBeenCalled()
    expect(result).toMatchObject({ ok: false, reason: 'unsupported' })
  })

  it('rejects a targeted managed DSH repair that still resolves to the system executable (#19313)', async () => {
    // System PATH shadows a repaired managed copy. A targeted repair that
    // still detects the old system version must not report success for the
    // unchanged executable.
    state.name = 'dsh'
    state.target = path.join(state.root, 'node_modules')
    const directory = path.join(state.target, '@deepseek-ai', 'dsh')
    await mkdir(directory, { recursive: true })
    await writeFile(
      path.join(directory, 'package.json'),
      JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.2.0', bin: { dsh: 'bin.js' } })
    )
    await writeFile(path.join(directory, 'bin.js'), 'installed')
    await symlink(path.join(directory, 'bin.js'), path.join(state.root, 'dsh'))
    const binaryManager = application.get('BinaryManager') as any
    const installByName = vi.fn(async ({ name, targetVersion }: { name: string; targetVersion?: string }) => {
      expect(name).toBe('dsh')
      expect(targetVersion).toBe('0.2.1')
      state.managed.dsh = '/managed/dsh'
    })
    const getToolSnapshots = vi.fn(async (names: string[]) => {
      const base = await binaryManager.getToolSnapshots(names)
      if (names.includes('dsh')) {
        return {
          ...base,
          dsh: {
            name: 'dsh',
            availability: { source: 'system', path: path.join(state.root, 'dsh') },
            application: { status: 'broken' }
          }
        }
      }
      return base
    })
    MockApplicationUtils.setService('BinaryManager', { ...binaryManager, getToolSnapshots, installByName })
    const service = new LocalAgentInstallService()
    vi.spyOn(service as any, 'resolveUpgradePlan').mockResolvedValue(undefined)
    const result = await service.install('deepseek-harness', '0.2.1')
    expect(installByName).toHaveBeenCalledWith({ name: 'dsh', targetVersion: '0.2.1' })
    expect(result).toMatchObject({ ok: false, reason: 'unsupported' })
  })

  it('accepts a latest-tagged managed DSH repair matching the managed version (#19313)', async () => {
    // `latest` resolves to a concrete version inside BinaryManager, so the
    // post-repair check must compare against that managed version instead of
    // the literal tag. Otherwise a successful repair is misreported as
    // unsupported after the install already changed.
    const repairedVersion = '0.2.1'
    const binaryManager = application.get('BinaryManager') as any
    let repaired = false
    const installByName = vi.fn(async ({ name, targetVersion }: { name: string; targetVersion?: string }) => {
      expect(name).toBe('dsh')
      expect(targetVersion).toBe('latest')
      repaired = true
      state.managed.dsh = '/managed/dsh'
    })
    const getToolSnapshots = vi.fn(async (names: string[]) => {
      const base = await binaryManager.getToolSnapshots(names)
      if (names.includes('dsh')) {
        if (!repaired) {
          return {
            ...base,
            dsh: { name: 'dsh', availability: { source: 'none' }, application: { status: 'broken' } }
          }
        }
        return {
          ...base,
          dsh: {
            name: 'dsh',
            availability: { source: 'mise', path: '/managed/dsh', version: repairedVersion },
            application: { status: 'applied', version: repairedVersion }
          }
        }
      }
      return base
    })
    MockApplicationUtils.setService('BinaryManager', { ...binaryManager, getToolSnapshots, installByName })
    const result = await new LocalAgentInstallService().install('deepseek-harness', 'latest')
    expect(installByName).toHaveBeenCalledWith({ name: 'dsh', targetVersion: 'latest' })
    expect(result).toMatchObject({ ok: true, reused: false, path: '/managed/dsh' })
  })

  it('accepts a latest-tagged managed DSH repair when verification loses version evidence but discovery selected managed (#19313)', async () => {
    // A transient failure of the second `mise ls` query must not turn a
    // successful repair into `unsupported` when post-repair discovery already
    // selected the repaired managed shim with a concrete version. A shadowing
    // system copy still fails closed (covered by the rejection test above).
    const repairedVersion = '0.2.1'
    const binaryManager = application.get('BinaryManager') as any
    let repaired = false
    let postRepairCalls = 0
    const installByName = vi.fn(async ({ name, targetVersion }: { name: string; targetVersion?: string }) => {
      expect(name).toBe('dsh')
      expect(targetVersion).toBe('latest')
      repaired = true
      state.managed.dsh = '/managed/dsh'
    })
    const getToolSnapshots = vi.fn(async (names: string[]) => {
      const base = await binaryManager.getToolSnapshots(names)
      if (names.includes('dsh')) {
        if (!repaired) {
          return {
            ...base,
            dsh: { name: 'dsh', availability: { source: 'none' }, application: { status: 'broken' } }
          }
        }
        postRepairCalls += 1
        if (postRepairCalls === 1) {
          // Post-repair discovery selects the repaired managed shim.
          return {
            ...base,
            dsh: {
              name: 'dsh',
              availability: { source: 'mise', path: '/managed/dsh', version: repairedVersion },
              application: { status: 'applied', version: repairedVersion }
            }
          }
        }
        // Verification lookup transiently loses version evidence.
        return {
          ...base,
          dsh: {
            name: 'dsh',
            availability: { source: 'mise', path: '/managed/dsh', version: repairedVersion },
            application: { status: 'applied' }
          }
        }
      }
      return base
    })
    MockApplicationUtils.setService('BinaryManager', { ...binaryManager, getToolSnapshots, installByName })
    const result = await new LocalAgentInstallService().install('deepseek-harness', 'latest')
    expect(installByName).toHaveBeenCalledWith({ name: 'dsh', targetVersion: 'latest' })
    expect(result).toMatchObject({ ok: true, reused: false, path: '/managed/dsh' })
  })

  it('rejects a latest-tagged managed DSH repair when the managed version cannot be verified (#19313)', async () => {
    // If the post-repair snapshot loses version evidence while a shadowing
    // system copy wins detection, the installer must fail verification
    // instead of reporting success for the unchanged executable.
    state.name = 'dsh'
    state.target = path.join(state.root, 'node_modules')
    const directory = path.join(state.target, '@deepseek-ai', 'dsh')
    await mkdir(directory, { recursive: true })
    await writeFile(
      path.join(directory, 'package.json'),
      JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.2.0', bin: { dsh: 'bin.js' } })
    )
    await writeFile(path.join(directory, 'bin.js'), 'installed')
    await symlink(path.join(directory, 'bin.js'), path.join(state.root, 'dsh'))
    const binaryManager = application.get('BinaryManager') as any
    let repaired = false
    const installByName = vi.fn(async ({ name, targetVersion }: { name: string; targetVersion?: string }) => {
      expect(name).toBe('dsh')
      expect(targetVersion).toBe('latest')
      repaired = true
      state.managed.dsh = '/managed/dsh'
    })
    const getToolSnapshots = vi.fn(async (names: string[]) => {
      const base = await binaryManager.getToolSnapshots(names)
      if (names.includes('dsh')) {
        if (!repaired) {
          // Broken managed tree with nothing usable: the `latest` upgrade
          // request reaches the managed repair (no system copy detected yet).
          return {
            ...base,
            dsh: { name: 'dsh', availability: { source: 'none' }, application: { status: 'broken' } }
          }
        }
        // Repair succeeded but the follow-up lookup loses version evidence
        // while a shadowing system copy wins detection.
        return {
          ...base,
          dsh: {
            name: 'dsh',
            availability: { source: 'system', path: path.join(state.root, 'dsh') },
            application: { status: 'applied' }
          }
        }
      }
      return base
    })
    MockApplicationUtils.setService('BinaryManager', { ...binaryManager, getToolSnapshots, installByName })
    const service = new LocalAgentInstallService()
    const result = await service.install('deepseek-harness', 'latest')
    expect(installByName).toHaveBeenCalledWith({ name: 'dsh', targetVersion: 'latest' })
    expect(result).toMatchObject({ ok: false, reason: 'unsupported' })
  })

  it('settles the latest-tagged version lookup as stopping when quitting during verification (#19313)', async () => {
    // After the managed repair settles, a slow managed-version lookup must not
    // hold onStop past the 5s budget: the lookup races the service abort and
    // settles as typed stopping.
    const repairedVersion = '0.2.1'
    const binaryManager = application.get('BinaryManager') as any
    let releaseLookup!: () => void
    const gate = new Promise<void>((resolve) => {
      releaseLookup = resolve
    })
    let repaired = false
    let postRepairSnapshots = 0
    const installByName = vi.fn(async ({ name, targetVersion }: { name: string; targetVersion?: string }) => {
      expect(name).toBe('dsh')
      expect(targetVersion).toBe('latest')
      repaired = true
      state.managed.dsh = '/managed/dsh'
    })
    const getToolSnapshots = vi.fn(async (names: string[]) => {
      const base = await binaryManager.getToolSnapshots(names)
      if (names.includes('dsh')) {
        if (!repaired) {
          return {
            ...base,
            dsh: { name: 'dsh', availability: { source: 'none' }, application: { status: 'broken' } }
          }
        }
        postRepairSnapshots += 1
        if (postRepairSnapshots > 1) {
          // Post-repair discovery already ran; the verification lookup hangs
          // until released.
          await gate
        }
        return {
          ...base,
          dsh: {
            name: 'dsh',
            availability: { source: 'mise', path: '/managed/dsh', version: repairedVersion },
            application: { status: 'applied', version: repairedVersion }
          }
        }
      }
      return base
    })
    MockApplicationUtils.setService('BinaryManager', { ...binaryManager, getToolSnapshots, installByName })
    const service = new LocalAgentInstallService()
    ;(service as any).onInit()
    const installing = service.install('deepseek-harness', 'latest')
    await vi.waitFor(() => expect(installByName).toHaveBeenCalled())
    // Wait until the verification lookup is pending (preflight, pre-repair
    // detection, post-repair discovery, then the version lookup).
    await vi.waitFor(() => {
      const calls = getToolSnapshots.mock.calls.filter(([names]) => names.includes('dsh')).length
      expect(calls).toBeGreaterThanOrEqual(4)
    })
    const stopping = (service as any).onStop()
    const timeout = (ms: number, message: string) =>
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error(message)), ms))
    await expect(Promise.race([stopping, timeout(2000, 'stop timed out')])).resolves.toBeUndefined()
    await expect(Promise.race([installing, timeout(2000, 'install did not settle on abort')])).resolves.toMatchObject({
      ok: false,
      reason: 'stopping'
    })
    releaseLookup()
  })

  it('settles post-repair discovery as stopping when quitting during the follow-up (#19313)', async () => {
    // After the managed repair settles, a slow shell refresh/detection must
    // not hold onStop past the 5s budget: the follow-up races the service
    // abort and settles as typed stopping.
    const binaryManager = application.get('BinaryManager') as any
    let releaseDiscovery!: () => void
    const gate = new Promise<void>((resolve) => {
      releaseDiscovery = resolve
    })
    let repaired = false
    const installByName = vi.fn(async () => {
      state.managed.dsh = '/managed/dsh'
      repaired = true
    })
    const getToolSnapshots = vi.fn(async (names: string[]) => {
      const base = await binaryManager.getToolSnapshots(names)
      if (names.includes('dsh')) {
        if (!repaired) {
          return {
            ...base,
            dsh: { name: 'dsh', availability: { source: 'none' }, application: { status: 'broken' } }
          }
        }
        // Post-repair detection hangs until released.
        await gate
        return base
      }
      return base
    })
    MockApplicationUtils.setService('BinaryManager', { ...binaryManager, getToolSnapshots, installByName })
    const service = new LocalAgentInstallService()
    ;(service as any).onInit()
    const installing = service.install('deepseek-harness')
    await vi.waitFor(() => expect(installByName).toHaveBeenCalled())
    // Wait until the post-repair follow-up is pending (a snapshot call after
    // the managed repair started).
    await vi.waitFor(() => {
      const calls = getToolSnapshots.mock.calls.filter(([names]) => names.includes('dsh')).length
      expect(calls).toBeGreaterThan(2)
    })
    const stopping = (service as any).onStop()
    const timeout = (ms: number, message: string) =>
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error(message)), ms))
    await expect(Promise.race([stopping, timeout(2000, 'stop timed out')])).resolves.toBeUndefined()
    await expect(Promise.race([installing, timeout(2000, 'install did not settle on abort')])).resolves.toMatchObject({
      ok: false,
      reason: 'stopping'
    })
    releaseDiscovery()
  })

  it('settles a delegated DSH repair within the stop budget on abort (#19313)', async () => {
    // Quitting during a delegated 30-min managed repair must not consume the
    // 5s service stop budget: the delegated operation races the service abort
    // so onStop settles even while mise work continues in the background.
    const binaryManager = application.get('BinaryManager') as any
    let releaseRepair!: () => void
    const gate = new Promise<void>((resolve) => {
      releaseRepair = resolve
    })
    const installByName = vi.fn(async () => {
      await gate
      state.managed.dsh = '/managed/dsh'
    })
    const getToolSnapshots = vi.fn(async (names: string[]) => {
      const base = await binaryManager.getToolSnapshots(names)
      if (names.includes('dsh') && !state.managed.dsh) {
        return {
          ...base,
          dsh: { name: 'dsh', availability: { source: 'none' }, application: { status: 'broken' } }
        }
      }
      return base
    })
    MockApplicationUtils.setService('BinaryManager', { ...binaryManager, getToolSnapshots, installByName })
    const service = new LocalAgentInstallService()
    ;(service as any).onInit()
    const installing = service.install('deepseek-harness')
    // Let the delegated repair start, then abort as onStop does.
    await vi.waitFor(() => expect(installByName).toHaveBeenCalled())
    const stopping = (service as any).onStop()
    await expect(
      Promise.race([stopping, new Promise((_, reject) => setTimeout(() => reject(new Error('stop timed out')), 2000))])
    ).resolves.toBeUndefined()
    releaseRepair()
    await expect(installing).resolves.toMatchObject({ ok: false, reason: 'stopping' })
  })

  it('returns typed stopping when abort lands during the DSH preflight snapshot (#19313)', async () => {
    // Quitting while the broken-managed-DSH snapshot is still pending must
    // settle Code Install as `{ ok: false, reason: 'stopping' }` instead of
    // rejecting the install promise outside the delegated handler. The
    // preflight wait races the service abort so `onStop` settles within the
    // 5s budget even while the snapshot query is still pending.
    const binaryManager = application.get('BinaryManager') as any
    let releaseSnapshot!: () => void
    const gate = new Promise<void>((resolve) => {
      releaseSnapshot = resolve
    })
    const getToolSnapshots = vi.fn(async (names: string[]) => {
      const base = await binaryManager.getToolSnapshots(names)
      if (names.includes('dsh')) {
        await gate
        return {
          ...base,
          dsh: { name: 'dsh', availability: { source: 'none' }, application: { status: 'broken' } }
        }
      }
      return base
    })
    const installByName = vi.fn(async () => {
      throw new Error('managed repair must not run after preflight abort')
    })
    MockApplicationUtils.setService('BinaryManager', { ...binaryManager, getToolSnapshots, installByName })
    const service = new LocalAgentInstallService()
    ;(service as any).onInit()
    const installing = service.install('deepseek-harness')
    // Hold the preflight pending, then quit as onStop does.
    await vi.waitFor(() => expect(getToolSnapshots).toHaveBeenCalled())
    const stopping = (service as any).onStop()
    // The stop hook must settle without waiting for the pending snapshot.
    await expect(
      Promise.race([stopping, new Promise((_, reject) => setTimeout(() => reject(new Error('stop timed out')), 2000))])
    ).resolves.toBeUndefined()
    await expect(
      Promise.race([
        installing,
        new Promise((_, reject) => setTimeout(() => reject(new Error('install did not settle on abort')), 2000))
      ])
    ).resolves.toMatchObject({ ok: false, reason: 'stopping' })
    releaseSnapshot()
    expect(installByName).not.toHaveBeenCalled()
  })

  it('releases DSH preflight abort listeners after completed checks (#19313)', async () => {
    // Each completed preflight raced the service abort; the snapshot winning
    // must not leave its abort callback attached (once:true only removes on
    // abort). Repeated completed checks must return listener counts to baseline.
    const binaryManager = application.get('BinaryManager') as any
    const getToolSnapshots = vi.fn(async (names: string[]) => {
      const base = await binaryManager.getToolSnapshots(names)
      if (names.includes('dsh')) {
        return {
          ...base,
          dsh: { name: 'dsh', availability: { source: 'none' }, application: { status: 'broken' } }
        }
      }
      return base
    })
    MockApplicationUtils.setService('BinaryManager', { ...binaryManager, getToolSnapshots })
    const service = new LocalAgentInstallService()
    ;(service as any).onInit()
    const signal = (service as any).abort.signal as AbortSignal
    const addSpy = vi.spyOn(signal, 'addEventListener')
    const removeSpy = vi.spyOn(signal, 'removeEventListener')
    for (let i = 0; i < 3; i++) {
      await expect((service as any).isBrokenManagedDshAbortAware()).resolves.toBe(true)
    }
    const abortAdds = addSpy.mock.calls.filter(([type]) => type === 'abort')
    const abortRemoves = removeSpy.mock.calls.filter(([type]) => type === 'abort')
    expect(abortAdds.length).toBe(3)
    expect(abortRemoves.length).toBe(3)
  })

  it('gives the regional mirror the same extended budget for DSH installs (#19313)', async () => {
    // With automatic China-region detection, the mirror attempt previously
    // timed out after 3 minutes while only the official-registry attempt had
    // the 30-minute DSH budget. A slow mirror install could still truncate
    // the same ~455-package graph, so both attempts now carry the DSH budget.
    state.name = 'dsh'
    state.china = true
    state.env = { FAIL_MIRROR: '1' }
    const binaryManager = application.get('BinaryManager') as any
    MockApplicationUtils.setService('BinaryManager', {
      ...binaryManager,
      installByName: vi.fn(async () => {
        throw new Error('managed repair unavailable for system-only')
      })
    })
    const service = new LocalAgentInstallService()
    const installTimeouts: (number | undefined)[] = []
    const run = (service as any).run.bind(service)
    vi.spyOn(service as any, 'run').mockImplementation(async (...args: any[]) => {
      if (args[1]?.[0] === 'install') installTimeouts.push(args[3])
      return run(...args)
    })
    const result = await service.install('deepseek-harness', undefined, true)
    expect(result).toMatchObject({ ok: true, reused: false })
    expect(installTimeouts).toEqual([30 * 60_000, 30 * 60_000])
  })

  it('uses the extended system budget with deterministic peer resolution for DSH fallback (#19313)', async () => {
    // System-only DSH fallback (or BinaryManager-unavailable) still carries the
    // 30-min budget and legacy-peer-deps opt-out so it does not truncate the
    // same 455-package graph the managed path protects.
    state.name = 'dsh'
    const binaryManager = application.get('BinaryManager') as any
    MockApplicationUtils.setService('BinaryManager', {
      ...binaryManager,
      installByName: vi.fn(async () => {
        throw new Error('managed repair unavailable for system-only')
      })
    })
    const result = await new LocalAgentInstallService().install('deepseek-harness', undefined, true)
    expect(result).toMatchObject({ ok: true, reused: false })
    const calls = await installCalls()
    expect(calls).toEqual([['install', '--global', '--engine-strict', '@deepseek-ai/dsh@latest']])
  })
  // oxlint-disable-next-line native-platform/explicit-tags -- These self-upgrade fixtures use POSIX paths and scripts.
  it.skipIf(process.platform === 'win32')(
    'upgrades a native Claude Code installation in place without npm and falls back to update',
    async () => {
      state.manager = ''
      const versionFile = path.join(state.root, '.local', 'share', 'claude', 'versions', '2.1.325')
      const entry = path.join(state.root, '.local', 'bin', 'claude')
      const logFile = path.join(state.root, 'claude-calls')
      await mkdir(path.dirname(versionFile), { recursive: true })
      await mkdir(path.dirname(entry), { recursive: true })
      await writeFile(
        versionFile,
        `#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('2.1.325 (Claude Code)'); process.exit(0); }
if (args[0] === 'install' && args[1] === '--help') { console.log('Usage: claude install [target]'); process.exit(0); }
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(args) + '\\n');
if (process.env.FAIL_EXACT === '1' && args[0] === 'install') { process.stderr.write('version not yet on channel'); process.exit(1); }
process.exit(0);
`
      )
      await chmod(versionFile, 0o755)
      await symlink(versionFile, entry)
      state.systemPaths.claude = entry
      vi.mocked(fetch).mockResolvedValue({
        ok: true,
        json: async () => ({ version: '2.1.355' })
      } as Response)

      const service = new LocalAgentInstallService()
      expect(await service.getVersion('claude', true)).toEqual({
        current: '2.1.325',
        latest: '2.1.355',
        canUpgrade: true
      })
      expect(await service.install('claude', '2.1.355')).toEqual({ ok: true, reused: false, path: entry })
      expect(await readFile(logFile, 'utf8')).toBe('["install","2.1.355"]\n')

      state.env.FAIL_EXACT = '1'
      expect(await service.install('claude', '2.1.356')).toEqual({ ok: true, reused: false, path: entry })
      expect(await readFile(logFile, 'utf8')).toBe('["install","2.1.355"]\n["install","2.1.356"]\n["update"]\n')
    }
  )

  // oxlint-disable-next-line native-platform/explicit-tags -- These self-upgrade fixtures use POSIX paths and scripts.
  it.skipIf(process.platform === 'win32')(
    'upgrades a native OpenCode installation with opencode upgrade --method curl',
    async () => {
      state.manager = ''
      const entry = path.join(state.root, '.opencode', 'bin', 'opencode')
      const logFile = path.join(state.root, 'opencode-calls')
      await mkdir(path.dirname(entry), { recursive: true })
      await writeFile(
        entry,
        `#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('1.0.0'); process.exit(0); }
if (args[0] === 'upgrade' && args[1] === '--help') { console.log('Options: --method <name>'); process.exit(0); }
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(args) + '\\n');
process.exit(0);
`
      )
      await chmod(entry, 0o755)
      state.systemPaths.opencode = entry
      vi.mocked(fetch).mockResolvedValue({
        ok: true,
        json: async () => ({
          agents: [
            {
              id: 'opencode',
              version: '1.2.0',
              distribution: {
                binary: {
                  'darwin-arm64': { archive: 'https://example.com/opencode.tar.gz', cmd: './opencode' },
                  'darwin-aarch64': { archive: 'https://example.com/opencode.tar.gz', cmd: './opencode' },
                  'darwin-x86_64': { archive: 'https://example.com/opencode.tar.gz', cmd: './opencode' },
                  'linux-aarch64': { archive: 'https://example.com/opencode.tar.gz', cmd: './opencode' },
                  'linux-x86_64': { archive: 'https://example.com/opencode.tar.gz', cmd: './opencode' }
                }
              }
            }
          ]
        })
      } as Response)

      const service = new LocalAgentInstallService()
      expect(await service.getVersion('opencode', true)).toEqual({
        current: '1.0.0',
        latest: '1.2.0',
        canUpgrade: true
      })
      expect(await service.install('opencode', '1.2.0')).toEqual({ ok: true, reused: false, path: entry })
      expect(await readFile(logFile, 'utf8')).toBe('["upgrade","1.2.0","--method","curl"]\n')
    }
  )

  // oxlint-disable-next-line native-platform/explicit-tags -- This fixture uses the POSIX fnm/nvm prefix layout.
  it.skipIf(process.platform === 'win32')(
    'upgrades an npm agent through its sibling prefix npm instead of the active npm',
    async () => {
      state.target = path.join(state.root, 'active-npm-root')
      const siblingPrefix = path.join(state.root, 'fnm', 'v22', 'installation')
      const siblingRoot = path.join(siblingPrefix, 'lib', 'node_modules')
      const pkgDir = path.join(siblingRoot, '@openai', 'codex')
      const siblingBinDir = path.join(siblingPrefix, 'bin')
      await mkdir(pkgDir, { recursive: true })
      await mkdir(siblingBinDir, { recursive: true })
      await writeFile(
        path.join(pkgDir, 'package.json'),
        JSON.stringify({ name: '@openai/codex', version: '0.1.0', bin: { codex: 'cli.js' } })
      )
      const cliFile = path.join(pkgDir, 'cli.js')
      await writeFile(cliFile, '#!/usr/bin/env node\nconsole.log("0.1.0")\n')
      await chmod(cliFile, 0o755)
      const siblingCalls = path.join(state.root, 'sibling-calls')
      const siblingNpm = path.join(siblingBinDir, 'npm')
      await writeFile(
        siblingNpm,
        `#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
if (args[0] === 'root' || args[0] === 'prefix') { process.stdout.write(${JSON.stringify(siblingRoot)}); }
else if (args[0] === 'config') { process.stdout.write('https://registry.npmjs.org/'); }
else { fs.appendFileSync(${JSON.stringify(siblingCalls)}, JSON.stringify(args) + '\\n'); }
`
      )
      await chmod(siblingNpm, 0o755)
      const entry = path.join(state.root, 'codex')
      await symlink(cliFile, entry)
      vi.mocked(fetch).mockResolvedValue({
        ok: true,
        json: async () => ({ version: '0.2.0' })
      } as Response)

      const service = new LocalAgentInstallService()
      expect(await service.getVersion('codex', true)).toEqual({
        current: '0.1.0',
        latest: '0.2.0',
        canUpgrade: true
      })
      expect(await service.install('codex', '0.2.0')).toEqual({ ok: true, reused: false, path: entry })
      expect(await readFile(siblingCalls, 'utf8')).toBe('["install","--global","@openai/codex@0.2.0"]\n')
      expect(fs.existsSync(path.join(state.root, 'calls'))).toBe(false)
    }
  )

  // oxlint-disable-next-line native-platform/explicit-tags -- This fixture uses a POSIX pnpm shell wrapper shim.
  it.skipIf(process.platform === 'win32')(
    'upgrades a globally pnpm-installed agent with pnpm add --global',
    async () => {
      state.manager = ''
      const pnpmRoot = path.join(state.root, 'pnpm-global', 'node_modules')
      const pkgDir = path.join(pnpmRoot, '@openai', 'codex')
      const pnpmCalls = path.join(state.root, 'pnpm-calls')
      const pnpmBin = path.join(state.root, 'pnpm')
      await mkdir(pkgDir, { recursive: true })
      await writeFile(
        path.join(pkgDir, 'package.json'),
        JSON.stringify({ name: '@openai/codex', version: '0.1.0', bin: { codex: 'cli.js' } })
      )
      const cliFile = path.join(pkgDir, 'cli.js')
      await writeFile(cliFile, '#!/usr/bin/env node\nconsole.log("0.1.0")\n')
      await chmod(cliFile, 0o755)
      await writeFile(
        pnpmBin,
        `#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
if (args[0] === 'root' && args[1] === '-g') { process.stdout.write(${JSON.stringify(pnpmRoot)}); }
else { fs.appendFileSync(${JSON.stringify(pnpmCalls)}, JSON.stringify(args) + '\\n'); }
`
      )
      await chmod(pnpmBin, 0o755)
      state.pnpm = pnpmBin
      const entry = path.join(state.root, 'codex')
      await writeFile(
        entry,
        `#!/bin/sh\nbasedir=$(dirname "$0")\nexec node "$basedir/pnpm-global/node_modules/@openai/codex/cli.js" "$@"\n`
      )
      await chmod(entry, 0o755)
      vi.mocked(fetch).mockResolvedValue({
        ok: true,
        json: async () => ({ version: '0.2.0' })
      } as Response)

      const service = new LocalAgentInstallService()
      expect(await service.getVersion('codex', true)).toEqual({
        current: '0.1.0',
        latest: '0.2.0',
        canUpgrade: true
      })
      expect(await service.install('codex', '0.2.0')).toEqual({ ok: true, reused: false, path: entry })
      expect(await readFile(pnpmCalls, 'utf8')).toBe('["add","--global","@openai/codex@0.2.0"]\n')
    }
  )

  // oxlint-disable-next-line native-platform/explicit-tags -- This fixture uses POSIX symlinks for bun global installs.
  it.skipIf(process.platform === 'win32')('upgrades a globally bun-installed agent with bun add --global', async () => {
    state.manager = ''
    const bunRoot = path.join(state.root, '.bun', 'install', 'global', 'node_modules')
    const pkgDir = path.join(bunRoot, '@openai', 'codex')
    const bunCalls = path.join(state.root, 'bun-calls')
    const bunBin = path.join(state.root, 'bun-bin')
    await mkdir(pkgDir, { recursive: true })
    await writeFile(
      path.join(pkgDir, 'package.json'),
      JSON.stringify({ name: '@openai/codex', version: '0.1.0', bin: { codex: 'cli.js' } })
    )
    const cliFile = path.join(pkgDir, 'cli.js')
    await writeFile(cliFile, '#!/usr/bin/env node\nconsole.log("0.1.0")\n')
    await chmod(cliFile, 0o755)
    await writeFile(
      bunBin,
      `#!/usr/bin/env node
const fs = require('fs');
fs.appendFileSync(${JSON.stringify(bunCalls)}, JSON.stringify(process.argv.slice(2)) + '\\n');
`
    )
    await chmod(bunBin, 0o755)
    state.bun = bunBin
    const entry = path.join(state.root, 'codex')
    await symlink(cliFile, entry)
    vi.mocked(fetch).mockResolvedValue({
      ok: true,
      json: async () => ({ version: '0.2.0' })
    } as Response)

    const service = new LocalAgentInstallService()
    expect(await service.getVersion('codex', true)).toEqual({
      current: '0.1.0',
      latest: '0.2.0',
      canUpgrade: true
    })
    expect(await service.install('codex', '0.2.0')).toEqual({ ok: true, reused: false, path: entry })
    expect(await readFile(bunCalls, 'utf8')).toBe('["add","--global","@openai/codex@0.2.0"]\n')
  })

  it('does not advertise external upgrades for bundled Claude Code binaries', async () => {
    const bundledPath = path.join(state.root, 'bundled-claude')
    await writeFile(bundledPath, 'bundled')
    state.bundledClaude = { path: bundledPath, version: '2.1.325' }

    expect(await new LocalAgentInstallService().getVersion('claude', true)).toEqual({
      current: '2.1.325',
      canUpgrade: false
    })
    expect(fetch).not.toHaveBeenCalled()
  })

  // oxlint-disable-next-line native-platform/explicit-tags -- Homebrew Caskroom paths are POSIX layouts.
  it.skipIf(process.platform === 'win32')(
    'returns a Homebrew upgradeHint without attempting in-app replacement',
    async () => {
      state.manager = ''
      const caskFile = path.join(state.root, 'opt', 'homebrew', 'Caskroom', 'claude-code', '2.1.325', 'claude')
      await mkdir(path.dirname(caskFile), { recursive: true })
      await writeFile(caskFile, '#!/usr/bin/env node\nconsole.log("2.1.325")\n')
      await chmod(caskFile, 0o755)
      state.systemPaths.claude = caskFile
      vi.mocked(fetch).mockResolvedValue({
        ok: true,
        json: async () => ({ version: '2.1.355' })
      } as Response)

      const service = new LocalAgentInstallService()
      expect(await service.getVersion('claude', true)).toEqual({
        current: '2.1.325',
        latest: '2.1.355',
        canUpgrade: false,
        upgradeHint: 'brew upgrade --cask claude-code'
      })
      expect(await service.install('claude', '2.1.355')).toEqual({ ok: false, reason: 'unsupported' })
    }
  )
  async function setupUpgradeableKilo(
    currentVersion = '7.7.0',
    latestVersion = '7.8.1',
    { advanceVersion = true }: { advanceVersion?: boolean } = {}
  ) {
    const directory = path.join(state.root, '@kilocode', 'cli')
    const packageJson = path.join(directory, 'package.json')
    const cliFile = path.join(directory, 'cli.js')
    await mkdir(directory, { recursive: true })
    await writeFile(
      packageJson,
      JSON.stringify({ name: '@kilocode/cli', version: currentVersion, bin: { kilo: 'cli.js' } })
    )
    await writeFile(cliFile, '#!/usr/bin/env node\nconsole.log(require("./package.json").version)\n')
    await chmod(cliFile, 0o755)
    await rm(path.join(state.root, 'kilo'), { force: true })
    await symlink(cliFile, path.join(state.root, 'kilo'))
    state.manager = path.join(state.root, 'npm')
    await writeFile(
      state.manager,
      `#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const args = process.argv.slice(2);
const root = process.env.INSTALL_ROOT;
if (args[0] === 'root' || args[0] === 'prefix' || (args[0] === 'tool' && args[1] === 'dir')) {
  process.stdout.write(process.env.INSTALL_TARGET);
} else if (args[0] === 'config') {
  process.stdout.write(process.env.INSTALL_REGISTRY);
} else {
  fs.appendFileSync(path.join(root, 'calls'), JSON.stringify(args) + '\\n');
  if (process.env.INSTALL_EXIT !== '0') {
    process.stderr.write(process.env.INSTALL_STDERR || 'installation failed');
    process.exit(Number(process.env.INSTALL_EXIT));
  }
  if (${JSON.stringify(advanceVersion)} && args[0] === 'install') {
    const spec = args[args.length - 1];
    const at = spec.lastIndexOf('@');
    if (at > 0) {
      const meta = JSON.parse(fs.readFileSync(${JSON.stringify(packageJson)}, 'utf8'));
      meta.version = spec.slice(at + 1);
      fs.writeFileSync(${JSON.stringify(packageJson)}, JSON.stringify(meta));
    }
  }
}
`
    )
    await chmod(state.manager, 0o755)
    vi.mocked(fetch).mockImplementation(
      async (url) =>
        ({
          ok: true,
          json: async () =>
            String(url).includes('registry.npmjs.org')
              ? { version: latestVersion }
              : {
                  agents: [{ id: 'kilo', distribution: { npx: { package: `@kilocode/cli@${latestVersion}` } } }]
                }
        }) as Response
    )
    return { packageJson }
  }

  function installMockScheduler() {
    const schedules = new Map<
      string,
      { trigger: unknown; callback: () => Promise<void> | void; dispose: ReturnType<typeof vi.fn> }
    >()
    const unregister = vi.fn((id: string) => {
      schedules.delete(id)
    })
    const registerSchedule = vi.fn((id: string, trigger: unknown, callback: () => Promise<void> | void) => {
      const dispose = vi.fn(() => unregister(id))
      schedules.set(id, { trigger, callback, dispose })
      return { dispose }
    })
    MockApplicationUtils.setService('SchedulerService', { registerSchedule, unregister })
    return {
      schedules,
      registerSchedule,
      unregister,
      async runScheduledAutoUpdate() {
        const entry = schedules.get('local-agent-install:auto-update')
        expect(entry).toBeDefined()
        schedules.delete('local-agent-install:auto-update')
        await entry!.callback()
      }
    }
  }

  async function flushAutoUpgradeDecision(service: LocalAgentInstallService, presetId = 'kilo') {
    // Runs the same inspectInstalledVersion async chain so any unblocked maybeAutoUpgrade reaches installTarget synchronously.
    await service.getVersion(presetId, false)
    await service.getVersion(presetId, false)
  }

  it('keeps getVersion read-only by default and auto-updates enabled CLIs only when autoUpgrade is requested', async () => {
    await setupUpgradeableKilo()
    const preferences = application.get('PreferenceService')
    const cache = application.get('CacheService')
    const setSharedSpy = vi.spyOn(cache, 'setShared')
    await preferences.set('feature.code_cli.auto_update', true)

    // Disabled agent should NOT trigger auto-update even with autoUpgrade: true
    agentService.createAgentWithId('disabled-kilo', {
      name: 'Kilo Disabled',
      type: 'local',
      model: null,
      localRuntime: { presetId: 'kilo', enabled: false, args: [], env: {} }
    })
    const service = new LocalAgentInstallService()
    expect(await service.getVersion('kilo', true, { autoUpgrade: true })).toEqual({
      current: '7.7.0',
      latest: '7.8.1',
      canUpgrade: true
    })
    await flushAutoUpgradeDecision(service)
    expect(setSharedSpy).not.toHaveBeenCalledWith('feature.local_agent.installing', expect.anything())
    await service._doStop()
    expect(fs.existsSync(path.join(state.root, 'calls'))).toBe(false)

    // Enabled agent with executableOverride should NOT trigger auto-update
    BaseService.resetInstances()
    agentService.updateAgent('disabled-kilo', {
      localRuntime: { presetId: 'kilo', enabled: true, executableOverride: '/custom/kilo', args: [], env: {} }
    })
    const serviceOverride = new LocalAgentInstallService()
    expect(await serviceOverride.getVersion('kilo', true, { autoUpgrade: true })).toEqual({
      current: '7.7.0',
      latest: '7.8.1',
      canUpgrade: true
    })
    await flushAutoUpgradeDecision(serviceOverride)
    expect(setSharedSpy).not.toHaveBeenCalledWith('feature.local_agent.installing', expect.anything())
    await serviceOverride._doStop()
    expect(fs.existsSync(path.join(state.root, 'calls'))).toBe(false)

    // Enabled agent with auto_update preference disabled should NOT trigger auto-update
    BaseService.resetInstances()
    agentService.updateAgent('disabled-kilo', {
      localRuntime: { presetId: 'kilo', enabled: true, executableOverride: undefined, args: [], env: {} }
    })
    await preferences.set('feature.code_cli.auto_update', false)
    const serviceOptOut = new LocalAgentInstallService()
    expect(await serviceOptOut.getVersion('kilo', true, { autoUpgrade: true })).toEqual({
      current: '7.7.0',
      latest: '7.8.1',
      canUpgrade: true
    })
    await flushAutoUpgradeDecision(serviceOptOut)
    expect(setSharedSpy).not.toHaveBeenCalledWith('feature.local_agent.installing', expect.anything())
    await serviceOptOut._doStop()
    expect(fs.existsSync(path.join(state.root, 'calls'))).toBe(false)

    // Enabled agent with auto_update enabled STILL stays read-only when autoUpgrade is omitted
    BaseService.resetInstances()
    await preferences.set('feature.code_cli.auto_update', true)
    const serviceReadOnly = new LocalAgentInstallService()
    expect(await serviceReadOnly.getVersion('kilo', true)).toEqual({
      current: '7.7.0',
      latest: '7.8.1',
      canUpgrade: true
    })
    await flushAutoUpgradeDecision(serviceReadOnly)
    expect(setSharedSpy).not.toHaveBeenCalledWith('feature.local_agent.installing', expect.anything())
    await serviceReadOnly._doStop()
    expect(fs.existsSync(path.join(state.root, 'calls'))).toBe(false)

    // Enabled agent with auto_update enabled AND autoUpgrade: true upgrades and publishes installing cache
    BaseService.resetInstances()
    setSharedSpy.mockClear()
    const serviceEnabled = new LocalAgentInstallService()
    expect(await serviceEnabled.getVersion('kilo', true, { autoUpgrade: true })).toEqual({
      current: '7.7.0',
      latest: '7.8.1',
      canUpgrade: true
    })
    await vi.waitFor(() => {
      expect(setSharedSpy).toHaveBeenCalledWith('feature.local_agent.installing', {
        kilo: { targetVersion: '7.8.1' }
      })
      expect(setSharedSpy).toHaveBeenLastCalledWith('feature.local_agent.installing', {})
    })
    await serviceEnabled._doStop()
    expect(await installCalls()).toEqual([['install', '--global', '@kilocode/cli@7.8.1']])
  })

  it('normalizes CodeCli IDs to canonical LocalAgentPreset IDs in feature.local_agent.installing and skips post-stop cache writes', async () => {
    state.name = 'claude'
    const cache = application.get('CacheService')
    const setSharedSpy = vi.spyOn(cache, 'setShared')
    const service = new LocalAgentInstallService()

    const result = await service.installCli({ name: 'claude', targetVersion: '2.1.355' })
    expect(result.ok).toBe(true)
    expect(setSharedSpy).toHaveBeenCalledWith('feature.local_agent.installing', {
      claude: { targetVersion: '2.1.355' }
    })
    expect(setSharedSpy).not.toHaveBeenCalledWith(
      'feature.local_agent.installing',
      expect.objectContaining({ 'claude-code': expect.anything() })
    )

    // Late operation cleanup during shutdown must not write to CacheService after abort
    setSharedSpy.mockClear()
    let releaseRefresh!: () => void
    const refreshGate = new Promise<Record<string, string>>((resolve) => {
      releaseRefresh = () => resolve({})
    })
    const shellEnv = await import('@main/utils/shellEnv')
    const refreshSpy = vi.spyOn(shellEnv, 'refreshShellEnv').mockImplementationOnce(() => refreshGate)
    const pendingInstall = service.installCli({ name: 'claude', targetVersion: '2.1.356' })
    expect(setSharedSpy).toHaveBeenCalledExactlyOnceWith('feature.local_agent.installing', {
      claude: { targetVersion: '2.1.356' }
    })
    setSharedSpy.mockClear()

    const stopping = service._doStop()
    releaseRefresh()
    await stopping
    await pendingInstall
    expect(setSharedSpy).not.toHaveBeenCalled()
    refreshSpy.mockRestore()
  })

  it('triggers background auto-upgrade from onLocalAgentEnabled only for eligible enabled agents', async () => {
    const { packageJson } = await setupUpgradeableKilo()
    const cache = application.get('CacheService')
    const setSharedSpy = vi.spyOn(cache, 'setShared')
    await application.get('PreferenceService').set('feature.code_cli.auto_update', true)
    agentService.createAgentWithId('enable-hook-kilo', {
      name: 'Kilo',
      type: 'local',
      model: null,
      localRuntime: { presetId: 'kilo', enabled: false, args: [], env: {} }
    })

    const service = new LocalAgentInstallService()
    service.onLocalAgentEnabled('kilo')
    await service.getVersion('kilo', true)
    await flushAutoUpgradeDecision(service)
    expect(setSharedSpy).not.toHaveBeenCalledWith('feature.local_agent.installing', expect.anything())
    expect(fs.existsSync(path.join(state.root, 'calls'))).toBe(false)

    agentService.updateAgent('enable-hook-kilo', {
      localRuntime: { presetId: 'kilo', enabled: true, args: [], env: {} }
    })
    service.onLocalAgentEnabled('kilo')
    await vi.waitFor(async () => {
      expect(JSON.parse(await readFile(packageJson, 'utf8')).version).toBe('7.8.1')
      expect(cache.getShared('feature.local_agent.installing')).toEqual({})
    })
    expect(await installCalls()).toEqual([['install', '--global', '@kilocode/cli@7.8.1']])
    await service._doStop()
  })

  it('defers auto-update for running managed hosts and idle/archive busy sessions without scanning historical untracked sessions', async () => {
    const { packageJson } = await setupUpgradeableKilo()
    await application.get('PreferenceService').set('feature.code_cli.auto_update', true)
    // Historical untracked session in SQLite + one tracked session
    const historicalSession = createLocalSession('active-kilo', 'kilo')
    const trackedSession = agentSessionService.create({
      agentId: 'active-kilo',
      name: 'Tracked Kilo',
      workspace: { type: 'system' }
    }).id
    const listIdsSpy = vi.spyOn(agentSessionService, 'listIdsByAgent')
    const cache = application.get('CacheService')
    vi.mocked(cache.setShared).mockClear()
    const scheduler = installMockScheduler()

    const service = new LocalAgentInstallService()
    await service._doInit()
    await service._doAllReady()

    // 1. Active managed WebUI host defers auto-update even with zero tracked sessions
    state.runningHosts.kilo = true
    await scheduler.runScheduledAutoUpdate()
    expect(cache.setShared).not.toHaveBeenCalledWith('feature.local_agent.installing', expect.anything())
    expect(fs.existsSync(path.join(state.root, 'calls'))).toBe(false)
    expect(listIdsSpy).not.toHaveBeenCalled()

    // 2. Session busy only under scope: 'idle' (e.g. connecting / pending approval / queued follow-ups) defers auto-update
    state.runningHosts.kilo = false
    state.openSessions = [trackedSession]
    state.busySessions[trackedSession] = { idle: true, archive: false, runtime: false }
    await scheduler.runScheduledAutoUpdate()
    expect(cache.setShared).not.toHaveBeenCalledWith('feature.local_agent.installing', expect.anything())
    expect(fs.existsSync(path.join(state.root, 'calls'))).toBe(false)

    // 3. Session busy only under scope: 'archive' (secondary branch turn) defers auto-update
    state.busySessions[trackedSession] = { idle: false, archive: true, runtime: false }
    await scheduler.runScheduledAutoUpdate()
    expect(cache.setShared).not.toHaveBeenCalledWith('feature.local_agent.installing', expect.anything())
    expect(fs.existsSync(path.join(state.root, 'calls'))).toBe(false)
    expect(historicalSession).not.toBe(trackedSession)
    expect(listIdsSpy).not.toHaveBeenCalled()

    // 4. Once host and tracked session are idle, the next check upgrades without having marked 7.8.1 as failed
    state.busySessions = {}
    await scheduler.runScheduledAutoUpdate()
    expect(JSON.parse(await readFile(packageJson, 'utf8')).version).toBe('7.8.1')
    expect(await installCalls()).toEqual([['install', '--global', '@kilocode/cli@7.8.1']])

    listIdsSpy.mockRestore()
    await service._doStop()
  })

  it('contains background auto-upgrade failures instead of leaking unhandled rejections', async () => {
    await setupUpgradeableKilo()
    await application.get('PreferenceService').set('feature.code_cli.auto_update', true)
    const service = new LocalAgentInstallService()
    const listAgents = vi.spyOn(agentService, 'listAgents').mockImplementation(() => {
      throw new Error('agent lookup failed')
    })
    try {
      service.onLocalAgentEnabled('kilo')
      await vi.waitFor(() => expect(service['backgroundTasks'].size).toBe(0))
    } finally {
      listAgents.mockRestore()
    }
    await service._doStop()
  })

  it('waits for active launch leases before installing and blocks new launches while waiting', async () => {
    const { packageJson } = await setupUpgradeableKilo()
    const service = new LocalAgentInstallService()
    const lease = service.acquirePresetLaunchLease('kilo')
    let settled = false
    const installing = service.install('kilo', '7.8.1')
    void installing.then(() => {
      settled = true
    })
    await Promise.resolve()
    expect(settled).toBe(false)
    expect(fs.existsSync(path.join(state.root, 'calls'))).toBe(false)
    expect(() => service.acquirePresetLaunchLease('kilo')).toThrow('Local agent is being updated')

    lease.dispose()
    await expect(installing).resolves.toMatchObject({ ok: true })
    expect(JSON.parse(await readFile(packageJson, 'utf8')).version).toBe('7.8.1')
  })

  it('waits for active launch leases before uninstalling and blocks new launches while waiting', async () => {
    const service = new LocalAgentInstallService()
    state.existing = path.join(state.root, 'managed-kilo')
    await writeFile(state.existing, 'managed')
    const lease = service.acquirePresetLaunchLease('kilo')
    let settled = false
    const uninstalling = service.uninstall('kilo', state.existing)
    void uninstalling.then(() => {
      settled = true
    })
    await Promise.resolve()
    expect(settled).toBe(false)
    expect(fs.existsSync(state.existing)).toBe(true)
    expect(() => service.acquirePresetLaunchLease('kilo')).toThrow('Local agent is being uninstalled')

    lease.dispose()
    await expect(uninstalling).resolves.toEqual({ ok: true })
    expect(fs.existsSync(state.existing)).toBe(false)
  })

  it('prevents an infinite auto-upgrade loop when an upgrade exits 0 without advancing the installed version', async () => {
    await setupUpgradeableKilo('7.7.0', '7.8.1', { advanceVersion: false })
    await application.get('PreferenceService').set('feature.code_cli.auto_update', true)
    agentService.createAgentWithId('lagging-kilo', {
      name: 'Kilo Lagging',
      type: 'local',
      model: null,
      localRuntime: { presetId: 'kilo', enabled: true, args: [], env: {} }
    })
    const scheduler = installMockScheduler()
    const service = new LocalAgentInstallService()
    await service._doInit()
    await service._doAllReady()

    // First pass runs the installer (exits 0), sees version stayed at 7.7.0, and marks 7.8.1 failed for this cycle
    await scheduler.runScheduledAutoUpdate()
    expect(await installCalls()).toEqual([['install', '--global', '@kilocode/cli@7.8.1']])

    // Subsequent version checks (such as renderer reactions to binary.availability_changed) must not re-trigger
    const setSharedSpy = vi.spyOn(application.get('CacheService'), 'setShared')
    setSharedSpy.mockClear()
    expect(await service.getVersion('kilo', true, { autoUpgrade: true })).toEqual({
      current: '7.7.0',
      latest: '7.8.1',
      canUpgrade: true
    })
    await flushAutoUpgradeDecision(service)
    expect(setSharedSpy).not.toHaveBeenCalledWith('feature.local_agent.installing', expect.anything())
    expect(await installCalls()).toHaveLength(1)

    await service._doStop()
  })

  it('preserves failure deduplication when an unrelated session becomes busy during a genuine install failure, while deferring mid-install busy races', async () => {
    const { packageJson } = await setupUpgradeableKilo()
    await application.get('PreferenceService').set('feature.code_cli.auto_update', true)
    const sessionId = createLocalSession('failing-kilo', 'kilo')
    const scheduler = installMockScheduler()
    const service = new LocalAgentInstallService()
    await service._doInit()
    await service._doAllReady()

    // Make the installer fail genuinely AND flip a session to busy before maybeAutoUpgrade inspects the failure result
    state.exit = '1'
    const cache = application.get('CacheService')
    const setSharedMock = vi.mocked(cache.setShared)
    const broadcastSpy = vi.spyOn(application.get('IpcApiService'), 'broadcast')
    const origSetShared = setSharedMock.getMockImplementation()!
    let flippedBusyOnFailure = false
    setSharedMock.mockImplementation((key, value, ttl) => {
      if (
        !flippedBusyOnFailure &&
        key === 'feature.local_agent.installing' &&
        Object.keys(value as Record<string, unknown>).length === 0
      ) {
        flippedBusyOnFailure = true
        state.openSessions = [sessionId]
        state.busySessions[sessionId] = { idle: true }
      }
      return origSetShared(key, value, ttl)
    })

    await scheduler.runScheduledAutoUpdate()
    setSharedMock.mockImplementation(origSetShared)
    expect(flippedBusyOnFailure).toBe(true)
    // Reset session to idle before the next version lookup
    state.openSessions = [sessionId]
    state.busySessions = {}
    expect(await installCalls()).toHaveLength(1)

    // Because busyInstallResults did NOT record this failure, 7.8.1 stays deduplicated even after sessions are idle
    setSharedMock.mockClear()
    await service.getVersion('kilo', true, { autoUpgrade: true })
    await flushAutoUpgradeDecision(service)
    expect(setSharedMock).not.toHaveBeenCalledWith('feature.local_agent.installing', expect.anything())
    expect(await installCalls()).toHaveLength(1)

    // Next scheduled pass clears failure markers; if a host starts right after installTarget begins (before closeIdleAgentSessions), it defers via busyInstallResults
    state.exit = '0'
    let startedHostMidInstall = false
    setSharedMock.mockImplementation((key, value, ttl) => {
      if (
        !startedHostMidInstall &&
        key === 'feature.local_agent.installing' &&
        'kilo' in (value as Record<string, unknown>)
      ) {
        startedHostMidInstall = true
        state.runningHosts.kilo = true
      }
      return origSetShared(key, value, ttl)
    })
    await scheduler.runScheduledAutoUpdate()
    setSharedMock.mockImplementation(origSetShared)
    expect(startedHostMidInstall).toBe(true)
    expect(await installCalls()).toHaveLength(1)

    // Because mid-install deferral recorded busyInstallResults, once host stops, getVersion autoUpgrade succeeds immediately
    state.runningHosts.kilo = false
    await service.getVersion('kilo', true, { autoUpgrade: true })
    await vi.waitFor(async () => {
      expect(JSON.parse(await readFile(packageJson, 'utf8')).version).toBe('7.8.1')
    })
    expect(await installCalls()).toHaveLength(2)
    expect(broadcastSpy).toHaveBeenCalledWith('binary.availability_changed', undefined)

    await service._doStop()
  })

  it('defers PreferenceService subscription until onAllReady, survives restart, and runs a trailing pass when toggled mid-scan', async () => {
    const { packageJson } = await setupUpgradeableKilo()
    agentService.createAgentWithId('scheduled-kilo', {
      name: 'Kilo',
      type: 'local',
      model: null,
      localRuntime: { presetId: 'kilo', enabled: true, args: [], env: {} }
    })
    const scheduler = installMockScheduler()
    const preferences = application.get('PreferenceService')
    const subscribeSpy = vi.spyOn(preferences, 'subscribeChange')
    await preferences.set('feature.code_cli.auto_update', true)

    const service = new LocalAgentInstallService()
    await service._doInit()
    // Phase.Background onInit must not touch BeforeReady PreferenceService before onAllReady
    expect(subscribeSpy).not.toHaveBeenCalled()
    expect(scheduler.registerSchedule).not.toHaveBeenCalled()

    await service._doAllReady()
    expect(subscribeSpy).toHaveBeenCalledWith('feature.code_cli.auto_update', expect.any(Function))
    expect(scheduler.registerSchedule).toHaveBeenCalledTimes(1)
    expect(scheduler.schedules.has('local-agent-install:auto-update')).toBe(true)

    // Hold the first scheduled scan inside fetch (returning a transient 503 on pass 1) while toggling auto_update off and back on
    let releaseFirstFetch!: () => void
    let firstFetchEntered!: () => void
    const entered = new Promise<void>((resolve) => {
      firstFetchEntered = resolve
    })
    const gate = new Promise<void>((resolve) => {
      releaseFirstFetch = resolve
    })
    let pausedOnce = false
    const defaultFetch = vi.mocked(fetch).getMockImplementation()!
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      if (!pausedOnce) {
        pausedOnce = true
        firstFetchEntered()
        await gate
        return { ok: false, status: 503 } as Response
      }
      return defaultFetch(input, init)
    })

    const inFlightPass = scheduler.runScheduledAutoUpdate()
    await entered
    await preferences.set('feature.code_cli.auto_update', false)
    expect(scheduler.schedules.has('local-agent-install:auto-update')).toBe(false)
    await preferences.set('feature.code_cli.auto_update', true)
    releaseFirstFetch()
    await inFlightPass

    // Only the trailing rerun pass (after pass 1's 503) could upgrade kilo to 7.8.1
    expect(JSON.parse(await readFile(packageJson, 'utf8')).version).toBe('7.8.1')
    expect(await installCalls()).toEqual([['install', '--global', '@kilocode/cli@7.8.1']])

    // Disabling disposes the registered schedule Disposable handle
    const activeSchedule = scheduler.schedules.get('local-agent-install:auto-update')!
    await preferences.set('feature.code_cli.auto_update', false)
    expect(activeSchedule.dispose).toHaveBeenCalledTimes(1)
    expect(scheduler.schedules.has('local-agent-install:auto-update')).toBe(false)

    // Re-enable and verify service restart (_doStop -> _doInit without a second _doAllReady) re-binds schedule & listener
    await preferences.set('feature.code_cli.auto_update', true)
    await service._doStop()
    expect(scheduler.schedules.has('local-agent-install:auto-update')).toBe(false)

    scheduler.registerSchedule.mockClear()
    await service._doInit()
    expect(scheduler.registerSchedule).toHaveBeenCalledTimes(1)
    expect(scheduler.schedules.has('local-agent-install:auto-update')).toBe(true)

    await service._doStop()
    expect(scheduler.schedules.has('local-agent-install:auto-update')).toBe(false)
  })

  it('keeps scanning on subsequent scheduled checks after an empty scan', async () => {
    await setupUpgradeableKilo()
    const scheduler = installMockScheduler()
    const preferences = application.get('PreferenceService')
    await preferences.set('feature.code_cli.auto_update', true)

    const service = new LocalAgentInstallService()
    await service._doInit()
    await service._doAllReady()

    // First scan runs with no enabled local agents and returns before any await.
    await scheduler.runScheduledAutoUpdate()
    await expect(installCalls()).rejects.toMatchObject({ code: 'ENOENT' })

    // After an eligible agent exists, the next scheduled scan must still run.
    agentService.createAgentWithId('late-kilo', {
      name: 'Kilo',
      type: 'local',
      model: null,
      localRuntime: { presetId: 'kilo', enabled: true, args: [], env: {} }
    })
    await scheduler.runScheduledAutoUpdate()
    expect(await installCalls()).toEqual([['install', '--global', '@kilocode/cli@7.8.1']])

    await service._doStop()
  })

  it('skips a delayed scheduled auto-upgrade without downgrading or reinstalling when a newer version was already installed', async () => {
    const { packageJson } = await setupUpgradeableKilo('7.7.0', '7.8.1')
    await application.get('PreferenceService').set('feature.code_cli.auto_update', true)
    agentService.createAgentWithId('race-kilo', {
      name: 'Kilo Race',
      type: 'local',
      model: null,
      localRuntime: { presetId: 'kilo', enabled: true, args: [], env: {} }
    })
    const scheduler = installMockScheduler()

    let releaseLookup!: () => void
    const lookupReleased = new Promise<void>((resolve) => {
      releaseLookup = resolve
    })
    let lookupStarted!: () => void
    const firstLookupStarted = new Promise<void>((resolve) => {
      lookupStarted = resolve
    })
    let held = false
    vi.mocked(fetch).mockImplementation(async (url) => {
      if (!held) {
        held = true
        lookupStarted()
        await lookupReleased
        return {
          ok: true,
          json: async () =>
            String(url).includes('registry.npmjs.org')
              ? { version: '7.8.1' }
              : { agents: [{ id: 'kilo', distribution: { npx: { package: '@kilocode/cli@7.8.1' } } }] }
        } as Response
      }
      return {
        ok: true,
        json: async () =>
          String(url).includes('registry.npmjs.org')
            ? { version: '7.9.0' }
            : { agents: [{ id: 'kilo', distribution: { npx: { package: '@kilocode/cli@7.9.0' } } }] }
      } as Response
    })

    const service = new LocalAgentInstallService()
    await service._doInit()
    await service._doAllReady()
    const scheduledPass = scheduler.runScheduledAutoUpdate()
    // Hold the scheduled pass inside its 7.8.1 lookup while the installed CLI is still 7.7.0.
    await firstLookupStarted

    // Meanwhile a newer 7.9.0 release is installed.
    expect(await service.install('kilo', '7.9.0')).toMatchObject({ ok: true, reused: false })
    expect(JSON.parse(await readFile(packageJson, 'utf8')).version).toBe('7.9.0')
    expect(await installCalls()).toEqual([['install', '--global', '@kilocode/cli@7.9.0']])

    // Resume the delayed 7.8.1 pass: it must re-check the installed version (7.9.0) and never downgrade to 7.8.1.
    releaseLookup()
    await scheduledPass
    expect(JSON.parse(await readFile(packageJson, 'utf8')).version).toBe('7.9.0')
    expect(await installCalls()).toEqual([['install', '--global', '@kilocode/cli@7.9.0']])

    await service._doStop()
  })
})
