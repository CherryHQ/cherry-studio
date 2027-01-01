import { accessSync, constants, existsSync, readFileSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { parse } from 'yaml'

const packagedState = vi.hoisted(() => ({ value: false }))
const getPathMock = vi.hoisted(() => vi.fn((key: string) => `/mock/${key}`))
const getAppPathMock = vi.hoisted(() => vi.fn(() => '/mock/app'))

vi.mock('electron', () => ({
  app: {
    getAppPath: getAppPathMock,
    getPath: getPathMock,
    get isPackaged() {
      return packagedState.value
    },
    setAppLogsPath: vi.fn()
  }
}))

import { buildPathRegistry, shouldAutoEnsure } from '../pathRegistry'

// Pure data-rule tests for `shouldAutoEnsure`. Decoupled from
// Application.getPath so that a regression in the auto-ensure rules can be
// localized to the rule table without rerunning the integration test
// suite, and so a single source of truth for the NO_ENSURE list lives in
// `pathRegistry.ts` (and is exercised here).
//
// We do NOT mock buildPathRegistry. The shouldAutoEnsure rule is pure; the
// local Electron mock also lets the path-layout test exercise the real registry.

beforeEach(() => {
  getAppPathMock.mockReset().mockReturnValue('/mock/app')
  getPathMock.mockReset().mockImplementation((key: string) => `/mock/${key}`)
})

afterEach(() => {
  packagedState.value = false
  vi.unstubAllGlobals()
})

describe('buildPathRegistry', () => {
  it('keeps the terminal executable outside asar while reading WASM assets through Electron', () => {
    getAppPathMock.mockReturnValue('/mock/app.asar')
    const registry = buildPathRegistry()
    expect(registry['feature.terminal.scope_helper_file']).toBe(
      path.join(
        '/mock/app.asar.unpacked/resources/binaries',
        `${process.platform}-${process.arch}`,
        process.platform === 'win32' ? 'terminal-scope.exe' : 'terminal-scope'
      )
    )
    expect(registry['feature.terminal.ghostty']).toBe(path.join('/mock/app.asar/resources/terminal/ghostty'))
    expect(shouldAutoEnsure('feature.terminal.scope_helper_file')).toBe(false)
    expect(shouldAutoEnsure('feature.terminal.ghostty')).toBe(false)
  })
  it('uses the installed native Computer Use runtime without a manual development binary', () => {
    getAppPathMock.mockReturnValue(path.resolve(import.meta.dirname, '../../../../..'))
    const runtime = buildPathRegistry()['feature.computer_use.runtime']
    const executable = process.platform === 'darwin' ? path.join(runtime, 'Contents/MacOS/OpenComputerUse') : runtime

    expect(statSync(executable).isFile()).toBe(true)
    expect(() => accessSync(executable, process.platform === 'win32' ? constants.F_OK : constants.X_OK)).not.toThrow()
    expect(shouldAutoEnsure('feature.computer_use.runtime')).toBe(false)
  })

  it('does not require optional Computer Use packages until the feature is used', () => {
    const registry = buildPathRegistry()
    expect(registry['app.root']).toBe('/mock/app')
    expect(() => registry['feature.computer_use.runtime']).toThrow()
  })

  it.each([
    ['darwin', 'Cherry Computer Use.app'],
    ['win32', 'open-computer-use.exe'],
    ['linux', 'open-computer-use']
  ])('reads the packaged %s Computer Use runtime from extraResources', (platform, name) => {
    packagedState.value = true
    vi.stubGlobal(
      'process',
      Object.defineProperties(Object.create(process), {
        platform: { value: platform },
        resourcesPath: { value: '/mock/resources' }
      })
    )
    expect(buildPathRegistry()['feature.computer_use.runtime']).toBe(path.join('/mock/resources', 'computer-use', name))
  })

  it('resolves WorkBuddy storage without creating it or using CodeBuddy configuration', () => {
    const previous = process.env.WORKBUDDY_CONFIG_DIR
    const previousCodeBuddy = process.env.CODEBUDDY_CONFIG_DIR
    try {
      delete process.env.WORKBUDDY_CONFIG_DIR
      process.env.CODEBUDDY_CONFIG_DIR = '/unrelated-codebuddy'
      expect(buildPathRegistry()['external.workbuddy.home']).toBe(path.join(os.homedir(), '.workbuddy'))
      process.env.WORKBUDDY_CONFIG_DIR = '/selected-workbuddy'
      expect(buildPathRegistry()['external.workbuddy.home']).toBe('/selected-workbuddy')
      expect(shouldAutoEnsure('external.workbuddy.home')).toBe(false)
    } finally {
      if (previous === undefined) delete process.env.WORKBUDDY_CONFIG_DIR
      else process.env.WORKBUDDY_CONFIG_DIR = previous
      if (previousCodeBuddy === undefined) delete process.env.CODEBUDDY_CONFIG_DIR
      else process.env.CODEBUDDY_CONFIG_DIR = previousCodeBuddy
    }
  })

  it.each(['darwin', 'win32', 'linux'] as const)(
    'locates the %s addon in target-specific unpackable resources',
    (platform) => {
      for (const arch of ['arm64', 'x64']) {
        vi.stubGlobal(
          'process',
          Object.defineProperties(Object.create(process), {
            platform: { value: platform },
            arch: { value: arch }
          })
        )
        expect(buildPathRegistry()['feature.external_app.native_file']).toBe(
          path.normalize(`/mock/app/resources/binaries/${platform}-${arch}/external-app.node`)
        )
      }
      expect(shouldAutoEnsure('feature.external_app.native_file')).toBe(false)
    }
  )

  it('leaves managed ACP materialization to the installation owner', () => {
    expect(shouldAutoEnsure('feature.acp.agents')).toBe(false)
  })
  it.each(['feature.terminal.integration', 'feature.pdfjs.cmaps', 'feature.pdfjs.standard_fonts'] as const)(
    'reads %s from the extraResources directory electron-builder ships',
    (key) => {
      const repoRoot = path.resolve(import.meta.dirname, '../../../../..')
      const { extraResources } = parse(readFileSync(path.join(repoRoot, 'electron-builder.yml'), 'utf8')) as {
        extraResources: { from: string; to: string }[]
      }
      vi.stubGlobal(
        'process',
        Object.defineProperties(Object.create(process), { resourcesPath: { value: '/mock/resources' } })
      )
      packagedState.value = true
      const shipped = path.relative('/mock/resources', buildPathRegistry()[key]).split(path.sep).join('/')
      packagedState.value = false
      const source = path.relative('/mock/app', buildPathRegistry()[key]).split(path.sep).join('/')

      expect(extraResources).toContainEqual({ from: source, to: shipped })
      expect(existsSync(path.join(repoRoot, source))).toBe(true)
    }
  )

  it('isolates voice scratch directories for profiles sharing the same basename', () => {
    const voiceTemp = (profile: string) => {
      getPathMock.mockImplementation((key) => (key === 'userData' ? profile : `/mock/${key}`))
      return buildPathRegistry()['feature.voice.temp']
    }

    const first = voiceTemp('/profiles/first/CherryStudio')
    expect(voiceTemp('/profiles/second/CherryStudio')).not.toBe(first)
    expect(voiceTemp('/profiles/first/./CherryStudio')).toBe(first)
  })

  it.each([
    ['win32', 'x64', false, '/mock/app/native/system-speech/dist/native/win32-x64/cherry-system-speech.exe'],
    ['win32', 'x64', true, '/mock/resources/system-speech/cherry-system-speech.exe'],
    ['darwin', 'arm64', false, '/mock/app/native/system-speech/dist/native/darwin-arm64/cherry-system-speech'],
    ['darwin', 'x64', true, '/mock/Cherry Studio.app/Contents/Helpers/cherry-system-speech'],
    ['darwin', 'arm64', true, '/mock/Cherry Studio.app/Contents/Helpers/cherry-system-speech']
  ] as const)('resolves the %s/%s packaged=%s system speech helper', (platform, arch, packaged, expected) => {
    vi.stubGlobal(
      'process',
      Object.defineProperties(Object.create(process), {
        platform: { value: platform },
        arch: { value: arch },
        resourcesPath: {
          value: platform === 'darwin' ? '/mock/Cherry Studio.app/Contents/Resources' : '/mock/resources'
        }
      })
    )
    packagedState.value = packaged
    expect(buildPathRegistry()['feature.voice.helper_file']).toBe(path.normalize(expected))
    expect(shouldAutoEnsure('feature.voice.helper_file')).toBe(false)
  })

  it('keeps the database and restore journal together under userData Data', () => {
    const registry = buildPathRegistry()
    const dataRoot = path.join('/mock/userData', 'Data')

    expect(registry['app.database.file']).toBe(path.join(dataRoot, 'cherrystudio.sqlite'))
    expect(registry['feature.backup.restore.file']).toBe(path.join(dataRoot, 'restore-journal.json'))
    expect(registry['feature.cherry_account.credentials_file']).toBe(
      path.join('/mock/userData', 'Credentials', 'cherry-account.json')
    )
  })

  it('keeps the Claude config under the Agents data directory', () => {
    const registry = buildPathRegistry()
    const claudeRoot = path.join('/mock/userData', 'Data', 'Agents', '.claude')

    expect(registry['feature.agents.claude.root']).toBe(claudeRoot)
    expect(registry['feature.agents.claude.skills']).toBe(path.join(claudeRoot, 'skills'))
  })

  it('keeps feature.mcp.stdio_shim.temp under userData/Runtime rather than shared appTemp', () => {
    const registry = buildPathRegistry()
    expect(registry['feature.mcp.stdio_shim.temp']).toBe(path.join('/mock/userData', 'Runtime', 'mcp-stdio-shim'))
  })

  it('keeps external skill exports under the user home without creating the shared directory', () => {
    const registry = buildPathRegistry()
    expect(registry['external.agents.skills']).toBe(path.join(registry['sys.home'], '.agents', 'skills'))
    expect(shouldAutoEnsure('external.agents.skills')).toBe(false)
  })

  it('keeps conditional Code Mate skill templates in read-only app resources', () => {
    const registry = buildPathRegistry()

    expect(registry['feature.code_cli.skills.builtin']).toBe(
      path.join(registry['app.root.resources'], 'code-cli-skills')
    )
    expect(shouldAutoEnsure('feature.code_cli.skills.builtin')).toBe(false)
  })

  it('keeps utility-process entry bundles read-only under the app root', () => {
    const registry = buildPathRegistry()

    expect(registry['app.utility_process']).toBe(path.join('/mock/app', 'out', 'utility-process'))
    expect(shouldAutoEnsure('app.utility_process')).toBe(false)
  })

  it('keeps pi runtime state under the Agents data directory', () => {
    const registry = buildPathRegistry()
    const piRoot = path.join('/mock/userData', 'Data', 'Agents', '.pi')

    expect(registry['feature.agents.pi.root']).toBe(piRoot)
    expect(registry['feature.agents.pi.sessions']).toBe(path.join(piRoot, 'sessions'))
    expect(registry['feature.agents.outputs']).toBe(path.join('/mock/userData', 'Data', 'Agents', '.outputs'))
    expect(shouldAutoEnsure('feature.agents.outputs')).toBe(true)
  })

  it('keeps the provider registry override under userData Runtime', () => {
    const registry = buildPathRegistry()

    expect(registry['feature.provider_registry.override']).toBe(
      path.join('/mock/userData', 'Runtime', 'provider-registry-override')
    )
    expect(shouldAutoEnsure('feature.provider_registry.override')).toBe(true)
  })

  it('keeps the isolated mise tree under the userData toolchain', () => {
    const registry = buildPathRegistry()
    const miseRoot = path.join('/mock/userData', 'Toolchain', 'mise')

    expect(registry['feature.binary.data']).toBe(miseRoot)
    expect(registry['feature.binary.data.isolated.localappdata']).toBe(path.join(miseRoot, 'localappdata'))
    expect(registry['feature.binary.data.isolated.appdata']).toBe(path.join(miseRoot, 'appdata'))
  })

  it('keeps the uv cache under Cherry home', () => {
    const registry = buildPathRegistry()
    const cacheRoot = path.join(registry['cherry.home'], 'cache', 'uv')

    expect(path.relative(cacheRoot, registry['feature.binary.data.uv_cache'])).toMatch(/^[a-f0-9]{64}$/)
  })

  it('leaves uv cache materialization to binary management', () => {
    expect(shouldAutoEnsure('feature.binary.data.uv_cache')).toBe(false)
  })

  it('separates uv caches by resolved profile identity without copying a spaced suffix into the cache leaf', () => {
    const uvCache = (profile: string) => {
      getPathMock.mockImplementation((key) => (key === 'userData' ? profile : `/mock/${key}`))
      return buildPathRegistry()['feature.binary.data.uv_cache']
    }

    const first = uvCache('/profiles/first/Dev Oslo')
    expect(uvCache('/profiles/second/Dev Oslo')).not.toBe(first)
    expect(uvCache('/profiles/first/./Dev Oslo')).toBe(first)
    expect(path.basename(first)).toMatch(/^[a-f0-9]{64}$/)
    expect(path.relative(path.join(buildPathRegistry()['cherry.home'], 'cache', 'uv'), first)).not.toMatch(/\s/u)
  })

  it('keeps persisted MCP resource blobs in Cherry temporary storage', () => {
    const registry = buildPathRegistry()

    expect(registry['feature.mcp.resource_results.temp']).toBe(
      path.join('/mock/temp', 'CherryStudio', 'mcp-resource-results')
    )
  })

  it('stores active traces under userData Runtime and keeps the old path cleanup-only', () => {
    const registry = buildPathRegistry()

    expect(registry['feature.trace']).toBe(path.join('/mock/userData', 'Runtime', 'trace'))
    expect(registry['v1.trace']).toBe(path.join(registry['cherry.home'], 'trace'))
    expect(shouldAutoEnsure('feature.trace')).toBe(true)
    expect(shouldAutoEnsure('v1.trace')).toBe(false)
  })

  it('keeps the old CLI install root cleanup-only', () => {
    const registry = buildPathRegistry()

    expect(registry['v1.cli.install']).toBe(path.join(registry['cherry.home'], 'install'))
    expect(shouldAutoEnsure('v1.cli.install')).toBe(false)
  })

  it('keeps the root database and Claude config cleanup-only', () => {
    const registry = buildPathRegistry()

    expect(registry['v1.database.file']).toBe(path.join('/mock/userData', 'cherrystudio.sqlite'))
    expect(registry['v1.agents.claude']).toBe(path.join('/mock/userData', '.claude'))
    expect(shouldAutoEnsure('v1.database.file')).toBe(false)
    expect(shouldAutoEnsure('v1.agents.claude')).toBe(false)
  })

  it('falls back when Electron cannot resolve an optional user system path', () => {
    getPathMock.mockImplementation((key: string) => {
      if (key === 'documents') {
        throw new Error("Failed to get 'documents' path")
      }
      return `/mock/${key}`
    })

    const registry = buildPathRegistry()

    expect(registry['sys.documents']).toBe(path.join(os.homedir(), 'Documents'))
    expect(registry['sys.downloads']).toBe('/mock/downloads')
    expect(registry['sys.desktop']).toBe('/mock/desktop')
  })

  it('registers the Cherry Assistant product manifest inside bundled resources', () => {
    const registry = buildPathRegistry()

    expect(registry['feature.agents.assistant.manifest.file']).toBe(
      path.join('/mock/app', 'resources', 'builtin-agents', 'cherry-assistant', 'product-manifest.json')
    )
  })

  it('registers the bundled Silero VAD weights without auto-creating them', () => {
    const registry = buildPathRegistry()

    expect(registry['feature.voice.activity_model_file']).toBe(
      path.join('/mock/app', 'resources', 'voice', 'silero-vad', 'silero_vad_16k.safetensors')
    )
    expect(shouldAutoEnsure('feature.voice.activity_model_file')).toBe(false)

    getAppPathMock.mockReturnValue(path.resolve(import.meta.dirname, '../../../../..'))
    expect(statSync(buildPathRegistry()['feature.voice.activity_model_file']).isFile()).toBe(true)
  })

  it('keeps Dia and Comet profiles separate from Chrome without creating external directories', () => {
    const registry = buildPathRegistry()
    expect(registry['external.browser.dia']).toBe(path.join(os.homedir(), 'Library/Application Support/Dia/User Data'))
    expect(registry['external.browser.comet']).toBe(
      process.platform === 'win32'
        ? path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData/Local'), 'Perplexity/Comet/User Data')
        : path.join(os.homedir(), 'Library/Application Support/Comet')
    )
    for (const browser of ['dia', 'comet'] as const) {
      expect(registry[`external.browser.${browser}`]).not.toBe(registry['external.browser.chrome'])
      expect(shouldAutoEnsure(`external.browser.${browser}`)).toBe(false)
    }
  })

  it('locates standard Vivaldi, Opera and Chromium data in their platform directories', () => {
    vi.spyOn(os, 'homedir').mockReturnValue('/browser-owner')
    vi.stubEnv('LOCALAPPDATA', '/local')
    vi.stubEnv('APPDATA', '/roaming')
    vi.stubEnv('XDG_CONFIG_HOME', '/config')
    try {
      const expected =
        process.platform === 'darwin'
          ? [
              '/browser-owner/Library/Application Support/Vivaldi',
              '/browser-owner/Library/Application Support/com.operasoftware.Opera',
              '/browser-owner/Library/Application Support/Chromium'
            ]
          : process.platform === 'win32'
            ? ['/local/Vivaldi/User Data', '/roaming/Opera Software/Opera Stable', '/local/Chromium/User Data']
            : ['/config/vivaldi', '/config/opera', '/config/chromium']
      const registry = buildPathRegistry()
      expect(
        (['vivaldi', 'opera', 'chromium'] as const).map((browser) => registry[`external.browser.${browser}`])
      ).toEqual(expected.map((directory) => path.normalize(directory)))
      for (const browser of ['vivaldi', 'opera', 'chromium'] as const)
        expect(shouldAutoEnsure(`external.browser.${browser}`)).toBe(false)
    } finally {
      vi.restoreAllMocks()
      vi.unstubAllEnvs()
    }
  })

  it('uses the shared user-owned DeepSeek Harness home', () => {
    const registry = buildPathRegistry()
    expect(registry['external.deepseek_harness.config']).toBe(path.join(os.homedir(), '.dsh'))
  })

  it('registers the platform-native default Hermes home as external data', () => {
    const registry = buildPathRegistry()
    const windowsBase = process.env.LOCALAPPDATA?.trim() || path.join(os.homedir(), 'AppData', 'Local')
    const expected =
      process.platform === 'win32' ? path.join(windowsBase, 'hermes') : path.join(os.homedir(), '.hermes')

    expect(registry['external.hermes.default_home']).toBe(expected)
    expect(shouldAutoEnsure('external.hermes.default_home')).toBe(false)
  })

  it('isolates the managed DeepSeek Harness workspace from the user home', () => {
    const registry = buildPathRegistry()
    expect(registry['feature.deepseek_harness.workspace']).toBe(
      path.join('/mock/userData', 'Data', 'DeepSeekHarness', 'Workspace')
    )
    expect(shouldAutoEnsure('feature.deepseek_harness.workspace')).toBe(true)
  })

  it('exposes the mini app package root under userData/Data', () => {
    expect(buildPathRegistry()['feature.mini_app.packages']).toBe(
      path.join('/mock/userData', 'Data', 'MiniApps', 'packages')
    )
  })

  it('keeps mini app data OUTSIDE the package tree', () => {
    // `packages/<id>` is wholesale-renamed on update and hashed by `hashTree`; a save
    // file inside it would die with the next update and churn `contentHash` per write.
    expect(buildPathRegistry()['feature.mini_app.data']).toBe(path.join('/mock/userData', 'Data', 'MiniApps', 'data'))
  })

  it('exposes the publish journal directory as its own key', () => {
    // Its own key, not a filename under `packages`: the journal is a DIRECTORY of per-app
    // files, and `getPath`'s filename argument names a file, not a subtree.
    expect(buildPathRegistry()['feature.mini_app.publish_journal']).toBe(
      path.join('/mock/userData', 'Data', 'MiniApps', '.publish-journal')
    )
  })

  it('ships builtin packages inside the bundle and never auto-creates them', () => {
    expect(buildPathRegistry()['feature.mini_app.builtin']).toBe(path.join('/mock/app/resources', 'builtin-mini-apps'))
    expect(buildPathRegistry()['feature.mini_app.logs']).toBe(path.join('/mock/logs', 'mini-apps'))
    // Same reason `feature.agents.builtin` is in NO_ENSURE: a signed, read-only tree.
    expect(shouldAutoEnsure('feature.mini_app.builtin')).toBe(false)
  })

  it('keeps Antigravity session data in a Cherry-owned isolated directory', () => {
    const registry = buildPathRegistry()

    expect(registry['feature.cli.antigravity.root']).toBe(path.join('/mock/userData', 'Data', 'CodeCli', 'Antigravity'))
    expect(shouldAutoEnsure('feature.cli.antigravity.root')).toBe(true)
    // The settings file must sit under the dir handed to the CLI as `--gemini_dir`,
    // in the fixed `antigravity-cli/` subdir the binary itself resolves.
    expect(registry['feature.cli.antigravity.settings.file']).toBe(
      path.join(registry['feature.cli.antigravity.root'], 'antigravity-cli', 'settings.json')
    )
    expect(shouldAutoEnsure('feature.cli.antigravity.settings.file')).toBe(true)
  })

  it('keeps transcripts where no backup of the profile finds them, without creating the folder on lookup', () => {
    const registry = buildPathRegistry()
    const folder = registry['feature.interpretation.transcripts']
    expect(folder.startsWith(registry['cherry.home'])).toBe(true)
    expect(folder.startsWith(registry['app.userdata'])).toBe(false)
    expect(shouldAutoEnsure('feature.interpretation.transcripts')).toBe(false)
  })

  it('keeps disposable workspace icons in the profile cache without creating it on lookup', () => {
    expect(buildPathRegistry()['feature.agents.workspace_icon_cache']).toBe(
      path.join('/mock/userData', 'Cache', 'WorkspaceIcons')
    )
    expect(shouldAutoEnsure('feature.agents.workspace_icon_cache')).toBe(false)
  })

  it('resolves current and legacy plugin roots without auto-creating them', () => {
    const registry = buildPathRegistry()

    expect(registry['feature.plugins.legacy_worktrees']).toBe(
      path.join(registry['feature.plugins.data'], 'builtin.vcs', 'worktrees')
    )
    expect(shouldAutoEnsure('feature.plugins.legacy_worktrees')).toBe(false)
    expect(registry['feature.plugins.user_assets.worktrees']).toBe(path.join(registry['cherry.home'], 'worktrees'))
    expect(registry['feature.plugins.user_assets.repos']).toBe(path.join(registry['cherry.home'], 'repos'))
    expect(registry['feature.agents.projects']).toBe(path.join(registry['cherry.home'], 'projects'))
    expect(shouldAutoEnsure('feature.plugins.user_assets.worktrees')).toBe(false)
    expect(shouldAutoEnsure('feature.plugins.user_assets.repos')).toBe(false)
    expect(shouldAutoEnsure('feature.agents.projects')).toBe(false)
  })
})

describe('pathRegistry.shouldAutoEnsure', () => {
  describe('cherry-owned directories — should auto-ensure', () => {
    it('returns true for cherry.bin', () => {
      expect(shouldAutoEnsure('cherry.bin')).toBe(true)
    })

    it('returns true for cherry.config', () => {
      expect(shouldAutoEnsure('cherry.config')).toBe(true)
    })

    it('returns true for cherry.home', () => {
      expect(shouldAutoEnsure('cherry.home')).toBe(true)
    })

    it('returns true for app.userdata (cherry-owned, no opt-out)', () => {
      expect(shouldAutoEnsure('app.userdata')).toBe(true)
    })

    it('returns true for the cherry-owned sub-key app.userdata.data', () => {
      expect(shouldAutoEnsure('app.userdata.data')).toBe(true)
    })

    it('returns true for the new app.session.cache key', () => {
      expect(shouldAutoEnsure('app.session.cache')).toBe(true)
    })

    it('returns true for feature.notes.data', () => {
      expect(shouldAutoEnsure('feature.notes.data')).toBe(true)
    })

    it('returns true for feature.files.data', () => {
      expect(shouldAutoEnsure('feature.files.data')).toBe(true)
    })

    it('returns true for the provider registry override (writable, not opted out)', () => {
      // The remote-updated override dir under Runtime is Cherry-owned and
      // writable — unlike the read-only bundled feature.provider_registry.data.
      expect(shouldAutoEnsure('feature.provider_registry.override')).toBe(true)
    })

    it('returns true for feature.mcp', () => {
      expect(shouldAutoEnsure('feature.mcp')).toBe(true)
    })

    it('returns true for feature.file_processing.temp', () => {
      expect(shouldAutoEnsure('feature.file_processing.temp')).toBe(true)
    })

    it('returns true for the Agent data root', () => {
      expect(shouldAutoEnsure('feature.agents.data')).toBe(true)
    })

    it('returns true for feature.agents.skills (now that its value is fixed)', () => {
      // Value was corrected from CHERRY_HOME/skills (the old orphan value)
      // to appUserDataData/Skills. The shouldAutoEnsure rule itself is
      // unchanged — it's not in NO_ENSURE — but exercising it here makes
      // the rename visible in the test suite.
      expect(shouldAutoEnsure('feature.agents.skills')).toBe(true)
    })
  })

  describe('cherry-owned files — should auto-ensure (Application.getPath ensures the dirname)', () => {
    // shouldAutoEnsure does not branch on file vs directory — that
    // distinction is handled at the Application.getPath layer via
    // `key.endsWith('file')`. The data rule simply says "this key is
    // not opted out". So the assertion below holds for both directory
    // and file keys that are not in NO_ENSURE.

    it('returns true for the new feature.version_log.file key', () => {
      expect(shouldAutoEnsure('feature.version_log.file')).toBe(true)
    })

    it('returns true for app.database.file', () => {
      expect(shouldAutoEnsure('app.database.file')).toBe(true)
    })

    it('returns true for the new feature.copilot.token_file key', () => {
      expect(shouldAutoEnsure('feature.copilot.token_file')).toBe(true)
    })

    it('returns true for the new feature.mcp.memory_file key', () => {
      expect(shouldAutoEnsure('feature.mcp.memory_file')).toBe(true)
    })
  })

  describe('sys.* prefix — never auto-ensure (OS-managed directories)', () => {
    it('returns false for sys.home', () => {
      expect(shouldAutoEnsure('sys.home')).toBe(false)
    })

    it('returns false for sys.downloads (covered by sys. prefix, not an exact entry)', () => {
      expect(shouldAutoEnsure('sys.downloads')).toBe(false)
    })

    it('returns false for sys.documents', () => {
      expect(shouldAutoEnsure('sys.documents')).toBe(false)
    })

    it('returns false for sys.appdata', () => {
      expect(shouldAutoEnsure('sys.appdata')).toBe(false)
    })

    it('returns false for sys.appdata.autostart (multi-segment under the sys. prefix)', () => {
      // Verifies the prefix match works on deeper nesting too — a key
      // like 'sys.appdata.autostart' must match the 'sys.' entry, not
      // require its own exact entry.
      expect(shouldAutoEnsure('sys.appdata.autostart')).toBe(false)
    })
  })

  describe('external.* prefix — never auto-ensure (third-party tool dirs)', () => {
    it('returns false for external.openclaw.config', () => {
      expect(shouldAutoEnsure('external.openclaw.config')).toBe(false)
    })

    it('returns false for the new external.obsidian.config_file key', () => {
      // Obsidian's config file lives in a directory that Cherry must
      // never create — Obsidian itself owns it. This is the canonical
      // case for the external.* prefix opt-out.
      expect(shouldAutoEnsure('external.obsidian.config_file')).toBe(false)
    })
  })

  describe('NO_ENSURE exact keys — read-only build artifacts', () => {
    it('returns false for the system-workspace and default-projects roots without creating directories', () => {
      expect(shouldAutoEnsure('feature.agents.system_workspaces')).toBe(false)
      expect(shouldAutoEnsure('feature.agents.projects')).toBe(false)
    })

    it('returns false for app.exe_file', () => {
      expect(shouldAutoEnsure('app.exe_file')).toBe(false)
    })

    it('returns false for app.portable_executable', () => {
      expect(shouldAutoEnsure('app.portable_executable')).toBe(false)
    })

    it('returns false for app.root', () => {
      expect(shouldAutoEnsure('app.root')).toBe(false)
    })

    it('returns false for app.install', () => {
      expect(shouldAutoEnsure('app.install')).toBe(false)
    })

    it('returns false for app.extra_resources (electron-builder extraResources root)', () => {
      expect(shouldAutoEnsure('app.extra_resources')).toBe(false)
    })

    it('returns false for app.root.resources (bundled asar-internal resources root)', () => {
      expect(shouldAutoEnsure('app.root.resources')).toBe(false)
    })

    it('returns false for app.root.resources.scripts', () => {
      expect(shouldAutoEnsure('app.root.resources.scripts')).toBe(false)
    })

    it('returns false for app.root.resources.binaries', () => {
      expect(shouldAutoEnsure('app.root.resources.binaries')).toBe(false)
    })

    it('returns false for app.database.migrations (packaged read-only path)', () => {
      expect(shouldAutoEnsure('app.database.migrations')).toBe(false)
    })

    it('returns false for the bundled Cherry Assistant product manifest', () => {
      expect(shouldAutoEnsure('feature.agents.assistant.manifest.file')).toBe(false)
    })

    it('does not auto-create the persist:webview session directory', () => {
      const registry = buildPathRegistry()

      expect(registry['app.session.webview']).toBe(path.join('/mock/sessionData', 'Partitions', 'webview'))
      expect(shouldAutoEnsure('app.session.webview')).toBe(false)
    })
  })

  describe('app.* keys NOT in NO_ENSURE — should auto-ensure', () => {
    // Sanity check that the exact-key opt-outs are not over-broad: any
    // app.* key that is not specifically listed must still auto-ensure.
    // Catches accidental over-matching of the NO_ENSURE table.

    it('returns true for app.logs (Electron logs dir, Cherry-owned)', () => {
      expect(shouldAutoEnsure('app.logs')).toBe(true)
    })

    it('returns true for app.crash_dumps', () => {
      expect(shouldAutoEnsure('app.crash_dumps')).toBe(true)
    })

    it('returns true for app.session', () => {
      expect(shouldAutoEnsure('app.session')).toBe(true)
    })

    it('returns true for app.temp', () => {
      expect(shouldAutoEnsure('app.temp')).toBe(true)
    })
  })
})
