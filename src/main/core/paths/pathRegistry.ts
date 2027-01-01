/**
 * Path registry — single source of truth for all main-process paths.
 * See `./README.md` for naming conventions and namespace taxonomy.
 *
 * Default to `feature.*` for active data; `v1.*` is cleanup-only.
 *
 * **File constraint**: No object literals besides the registry itself — the
 * ESLint rule `data-schema-key/valid-key` validates every string-keyed property.
 * Helper constants must be primitives; put helper objects in a separate file.
 */

import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'

import { app } from 'electron'

import { loggerService } from '@logger'
import { isMac, isWin } from '@main/core/platform'

import { CHERRY_HOME, LOGS_DIR } from './constants'

const logger = loggerService.withContext('PathRegistry')

type UserSystemPathName = 'desktop' | 'documents' | 'downloads'

function getUserSystemPath(name: UserSystemPathName, fallback: string): string {
  try {
    return app.getPath(name)
  } catch (error) {
    logger.warn(`Failed to resolve system path '${name}', using fallback '${fallback}'`, error as Error)
    return fallback
  }
}

/**
 * Build the frozen path registry. Called once during preboot (after
 * `app.setPath('userData', ...)`, before `app.whenReady()`).
 *
 * Every value must be resolvable in preboot — only sync Electron APIs,
 * `process.resourcesPath`, and Node built-ins. No service dependencies.
 *
 * Access via `application.getPath(key, filename?)` only; do not import
 * this function directly (reserved for Application.ts and tests).
 */
export function buildPathRegistry() {
  // Intermediate vars (primitives only — no object literals in this file).
  const sysHome = os.homedir()
  const appUserData = app.getPath('userData')
  const appUserDataData = path.join(appUserData, 'Data')
  const appUserDataRuntime = path.join(appUserData, 'Runtime')
  const appUserDataProviderRegistryOverride = path.join(appUserDataRuntime, 'provider-registry-override')
  const appUserDataToolchain = path.join(appUserData, 'Toolchain')
  const appUserDataToolchainMise = path.join(appUserDataToolchain, 'mise')
  const appSession = app.getPath('sessionData')
  const sysTemp = app.getPath('temp')
  const appTemp = path.join(sysTemp, 'CherryStudio')
  // electron-builder `extraResources` output — distinct from appRootResources
  const appExtraResources = process.resourcesPath
  // `resources/` inside asar (bundled assets) — distinct from appExtraResources
  const appRootResources = path.join(app.getAppPath(), 'resources')
  const voiceHelperFilename = process.platform === 'win32' ? 'cherry-system-speech.exe' : 'cherry-system-speech'

  return Object.freeze({
    // -- A. cherry.* — CHERRY_HOME infrastructure --
    'cherry.home': CHERRY_HOME,
    'cherry.bin': path.join(CHERRY_HOME, 'bin'),
    'cherry.config': path.join(CHERRY_HOME, 'config'),

    // -- B. sys.* — OS directories (prefer app.* or cherry.* for Cherry-owned paths) --
    'sys.home': sysHome,
    'sys.temp': sysTemp, // OS-wide; prefer app.temp for Cherry-specific temp
    'sys.temp.shared': isWin ? sysTemp : '/tmp', // What `/tmp` means in a shell; Git Bash maps it to the user's temp
    'sys.downloads': getUserSystemPath('downloads', path.join(sysHome, 'Downloads')),
    'sys.documents': getUserSystemPath('documents', path.join(sysHome, 'Documents')),
    'sys.desktop': getUserSystemPath('desktop', path.join(sysHome, 'Desktop')),
    'sys.appdata': app.getPath('appData'), // OS root; use app.userdata for Cherry-owned
    'sys.appdata.autostart': path.join(app.getPath('appData'), 'autostart'), // Linux only

    // -- C. app.* — the Electron application itself --
    'app.root': app.getAppPath(), // app code; asar in packaged mode
    // ⚠ app.root.resources (asar-bundled) vs app.extra_resources (electron-builder extraResources) are DIFFERENT locations.
    'app.root.resources': appRootResources,
    'app.root.resources.scripts': path.join(appRootResources, 'scripts'),
    'app.root.resources.binaries': path.join(appRootResources, 'binaries'),
    'app.utility_process': path.join(app.getAppPath(), 'out', 'utility-process'), // utility-process entry bundles
    'app.exe_file': app.getPath('exe'),
    'app.portable_executable': process.env.PORTABLE_EXECUTABLE_FILE || '',
    'app.install': path.dirname(app.getPath('exe')), // directory containing the executable
    'app.logs': LOGS_DIR,
    'app.crash_dumps': app.getPath('crashDumps'),
    'app.session': appSession,
    'app.session.partitions': path.join(appSession, 'Partitions'),
    'app.session.cache': path.join(appSession, 'Cache'), // Chromium cache Directory
    'app.session.webview': path.join(appSession, 'Partitions', 'webview'), // persist:webview Chromium partition
    'app.pi_acp.file': app.isPackaged
      ? path.join(appExtraResources, 'pi-acp', 'index.mjs')
      : path.join(app.getAppPath(), 'out', 'pi-acp', 'index.mjs'),
    'app.extra_resources': appExtraResources, // electron-builder extraResources output root
    'app.temp': appTemp, // Cherry-specific temp under sys.temp
    'app.userdata': appUserData, // Electron per-app data dir (Cherry-owned)
    'app.userdata.data': appUserDataData,
    'app.database.file': path.join(appUserDataData, 'cherrystudio.sqlite'),
    // Dev: relative to __dirname; packaged: shipped via extraResources
    'app.database.migrations': app.isPackaged
      ? path.join(appExtraResources, 'migrations/sqlite-drizzle')
      : path.join(__dirname, '../../migrations/sqlite-drizzle'),

    // -- D. feature.* — grouped by feature, physical location is irrelevant --
    'feature.terminal.scope_helper_file': path.join(
      app.getAppPath().replace(/\.asar$/, '.asar.unpacked'),
      'resources',
      'binaries',
      `${process.platform}-${process.arch}`,
      process.platform === 'win32' ? 'terminal-scope.exe' : 'terminal-scope'
    ),
    'feature.terminal.ghostty': path.join(appRootResources, 'terminal', 'ghostty'),
    'feature.terminal.integration': path.join(
      app.isPackaged ? appExtraResources : appRootResources,
      'terminal',
      'shellIntegration'
    ),
    'feature.external_app.native_file': path.join(
      appRootResources,
      'binaries',
      `${process.platform}-${process.arch}`,
      'external-app.node'
    ),

    'feature.selection.native_panel_file': path.join(
      appRootResources,
      'binaries',
      `darwin-${process.arch}`,
      'selection-panel.node'
    ),

    'feature.remote_access.identity_file': path.join(appUserDataRuntime, 'remote-identity.enc'),
    'feature.remote_access.staged_identity_file': path.join(appUserDataRuntime, 'remote-identity.enc.pending'),
    'feature.remote_access.identity_backup_file': path.join(appUserDataRuntime, 'remote-identity.enc.bak'),
    'feature.remote_access.identity_reset_file': path.join(appUserDataRuntime, 'remote-identity.reset'),
    // Plaintext fallback (0600) used only when no OS key store is available
    'feature.remote_access.plain_identity_file': path.join(appUserDataRuntime, 'remote-identity.key'),

    get 'feature.computer_use.runtime'() {
      const name =
        process.platform === 'darwin'
          ? 'Cherry Computer Use.app'
          : process.platform === 'win32'
            ? 'open-computer-use.exe'
            : 'open-computer-use'
      if (app.isPackaged) return path.join(appExtraResources, 'computer-use', name)
      // Resolve on demand so an absent optional native package cannot prevent application startup.
      const sdkEntry = createRequire(path.join(app.getAppPath(), 'package.json')).resolve('@cherrystudio/computer-use')
      const nativeManifest = createRequire(sdkEntry).resolve(
        `@cherrystudio/computer-use-${process.platform}-${process.arch}/package.json`
      )
      return path.join(path.dirname(nativeManifest), 'runtime', name)
    },

    // Provider registry data (models.json, providers.json, etc.)
    'feature.provider_registry.data': app.isPackaged
      ? path.join(appExtraResources, 'provider-registry')
      : path.join(__dirname, '../../packages/provider-registry/data'),

    // Remote-updated override copy of the registry JSON, preferred over the
    // bundled data when present (see ProviderRegistryUpdaterService). Writable.
    'feature.provider_registry.override': appUserDataProviderRegistryOverride,

    // Isolated preload for site `<webview>` guests. Local mini apps keep their capability bridge.
    'feature.webview.preload_file': path.join(app.getAppPath(), 'out/preload/webview.js'),
    'feature.mcp.app_preload_file': path.join(app.getAppPath(), 'out/preload/mcpAppGuest.js'),

    // Local embedding model cache (transformers.js HF cache root, downloaded on first use)
    'feature.embedding.models': path.join(appUserDataRuntime, 'models', 'qwen3-embedding'),

    // Local privacy redaction NER model weights (downloaded on demand)
    'feature.redaction.models': path.join(appUserDataRuntime, 'models', 'astrlink-guard-int8'),

    'feature.claude_code.binary': path.join(appUserDataToolchain, 'claude-agent-sdk'),

    // Managed Windows PowerShell 7 portable runtime, downloaded silently when missing on Windows.
    'feature.binary.powershell': path.join(appUserDataToolchain, 'powershell'),

    // onnxruntime-node native binary (napi addon + shared lib), downloaded on first
    // use of local embedding or local OCR — see ai/localModel's shared artifacts.
    'feature.onnxruntime.binary': path.join(appUserDataToolchain, 'onnxruntime'),

    // sherpa-onnx native binding and its private onnxruntime, downloaded on demand.
    'feature.sherpa_onnx.binary': path.join(appUserDataToolchain, 'sherpa-onnx'),

    // ASR model files, downloaded on demand.
    'feature.asr.qwen3': path.join(appUserDataRuntime, 'models', 'qwen3-asr-1.7b-8bit'),
    'feature.asr.funasr': path.join(appUserDataRuntime, 'models', 'funasr-nano'),
    'feature.asr.x_asr': path.join(appUserDataRuntime, 'models', 'x-asr-zh-en-960ms-int8'),
    // Translation model files, downloaded on demand.
    'feature.translation.hy_mt3': path.join(appUserDataRuntime, 'models', 'hy-mt3-1.8b-q4_k_m'),
    // Model that tells speakers apart, downloaded on demand.
    'feature.diarization.nemotron': path.join(appUserDataRuntime, 'models', 'nemotron-3-diarization-q4'),
    'feature.mlx.binary': path.join(appUserDataToolchain, 'mlx-node'),

    'feature.ffmpeg.binary': path.join(appUserDataToolchain, 'ffmpeg'),
    'feature.llama_server.binary': path.join(appUserDataToolchain, 'llama-server'),
    'feature.llm.models': path.join(appUserDataRuntime, 'models', 'gguf'),
    'feature.tts.qwen3': path.join(appUserDataRuntime, 'models', 'qwen3-tts-0.6b-customvoice-8bit'),
    'feature.tts.kokoro': path.join(appUserDataRuntime, 'models', 'kokoro-multi-lang-v1.1'),

    // BabelDOC runtime cache (layout model, fonts, CMap/tiktoken assets)
    'feature.pdf_translation.babeldoc': path.join(appUserDataRuntime, 'models', 'babeldoc'),

    'feature.pdfjs.cmaps': app.isPackaged
      ? path.join(appExtraResources, 'pdfjs', 'cmaps')
      : path.join(app.getAppPath(), 'node_modules', 'pdfjs-dist', 'cmaps'),
    'feature.pdfjs.standard_fonts': app.isPackaged
      ? path.join(appExtraResources, 'pdfjs', 'standard_fonts')
      : path.join(app.getAppPath(), 'node_modules', 'pdfjs-dist', 'standard_fonts'),

    // BinaryManager (tool manager)
    'feature.binary.data': appUserDataToolchainMise,
    'feature.binary.data.cache': path.join(appUserDataToolchainMise, 'cache'),
    'feature.binary.data.npm_cache': isWin
      ? path.join(appUserDataToolchainMise, 'localappdata', 'npm-cache', '_cacache')
      : path.join(appUserDataToolchainMise, 'home', '.npm', '_cacache'),
    'feature.binary.data.aube_metadata_cache': path.join(
      appUserDataToolchainMise,
      'xdg',
      'cache',
      'aube',
      'packuments-full-v1'
    ),
    // Cherry-provisioned CPython for pipx tools. mise is never told about it —
    // naming a Python runtime there is what makes mise fetch its own from
    // GitHub releases (see binaryManager/pythonRuntime.ts).
    'feature.binary.data.uv_python': path.join(appUserDataToolchainMise, 'uv-python'),
    // Outside feature.binary.data: install XDG_CACHE_HOME inherits macOS userData's space, as do uv's sdist build dirs.
    'feature.binary.data.uv_cache': path.join(
      CHERRY_HOME,
      'cache',
      'uv',
      createHash('sha256').update(path.resolve(appUserData)).digest('hex')
    ),
    // Windows-only: %LOCALAPPDATA%/%APPDATA% relocated into the isolated install
    // home so mise's aqua signature verification resolves its cache/config dirs
    // without reading the user's real values (see getBinaryIsolatedHomeEnv).
    'feature.binary.data.isolated.localappdata': path.join(appUserDataToolchainMise, 'localappdata'),
    'feature.binary.data.isolated.appdata': path.join(appUserDataToolchainMise, 'appdata'),
    // mise's rust recipe drives rustup, which keeps its toolchains outside the
    // mise install dir. Pinning both homes keeps install and execution pointed at
    // the same copy — the user's real ~/.rustup is never read or written.
    'feature.binary.data.isolated.rustup': path.join(appUserDataToolchainMise, 'rustup'),
    'feature.binary.data.isolated.cargo': path.join(appUserDataToolchainMise, 'cargo'),

    // DeepSeek Harness
    'feature.deepseek_harness.workspace': path.join(appUserDataData, 'DeepSeekHarness', 'Workspace'),

    // Code CLI session data. `root` is handed to the binary as `--gemini_dir`; the
    // CLI itself resolves its settings under the fixed `antigravity-cli/` subdir.
    'feature.cli.antigravity.root': path.join(appUserDataData, 'CodeCli', 'Antigravity'),
    'feature.cli.antigravity.settings.file': path.join(
      appUserDataData,
      'CodeCli',
      'Antigravity',
      'antigravity-cli',
      'settings.json'
    ),

    // MCP
    'feature.mcp': path.join(CHERRY_HOME, 'mcp'),
    'feature.mcp.oauth': path.join(CHERRY_HOME, 'config', 'mcp', 'oauth'),
    'feature.mcp.workspace': path.join(appUserDataData, 'Workspace'),
    // MCP memory server's knowledge-graph JSON for the built-in MCP server
    'feature.mcp.memory_file': path.join(CHERRY_HOME, 'config', 'memory.json'),
    // `@cherry/mcp-auto-install` owns both: its Registry API cache, and the config file it
    // writes to instead of probing the user's other MCP clients
    'feature.mcp.registry_file': path.join(CHERRY_HOME, 'config', 'mcp-registry.json'),
    'feature.mcp.auto_install_settings_file': path.join(CHERRY_HOME, 'config', 'mcp-auto-install-settings.json'),

    // Copilot token
    'feature.copilot.token_file': path.join(CHERRY_HOME, 'config', '.copilot_token'),

    // Cherry Cloud account credentials (device identity is retained when the session is cleared)
    'feature.cherry_account.credentials_file': path.join(appUserData, 'Credentials', 'cherry-account.json'),

    // Trace
    'feature.trace': path.join(appUserDataRuntime, 'trace'),

    // OVMS (OpenVINO Model Server)
    'feature.ovms': path.join(CHERRY_HOME, 'ovms'),
    'feature.ovms.ovms': path.join(CHERRY_HOME, 'ovms', 'ovms'),
    'feature.ovms.patch': path.join(CHERRY_HOME, 'ovms', 'patch'),
    'feature.ovms.ovocr': path.join(CHERRY_HOME, 'ovms', 'ovocr'),

    // Agents
    'feature.agents.command_parser_assets': path.join(app.getAppPath(), 'out', 'main', 'assets', 'command-parsers'),
    'feature.agents.remote_avatar_assets': path.join(app.getAppPath(), 'out', 'main', 'assets', 'remote-agent-avatars'),
    'feature.agents.local_avatar_sources': path.join(app.getAppPath(), 'packages', 'ui', 'icons'),
    'feature.code_cli.skills.builtin': path.join(appRootResources, 'code-cli-skills'), // conditional Code Mate skill templates (read-only)
    'feature.agents.skills.builtin': path.join(appRootResources, 'skills'), // bundled skill templates (read-only)
    'feature.agents.skills': path.join(appUserDataData, 'Skills'), // installed skills storage
    'feature.agents.skills.install.temp': path.join(appTemp, 'skill-install'),
    'feature.agents.claude.sandbox_status.temp': path.join(appTemp, 'claude-sandbox-status'),
    'feature.agents.claude.root': path.join(appUserDataData, 'Agents', '.claude'), // v1 userData/.claude is copied here during v2 migration
    'feature.agents.claude.skills': path.join(appUserDataData, 'Agents', '.claude', 'skills'), // symlinks → feature.agents.skills
    // Claude Code's own session transcripts under Cherry's config dir. A registry key
    // (not a joined path) so the orphan sweep can never be pointed at the user's ~/.claude.
    'feature.agents.claude.projects': path.join(appUserDataData, 'Agents', '.claude', 'projects'),
    'feature.agents.channels': path.join(appUserDataData, 'Channels'),
    'feature.agents.launch_overlays': path.join(appUserDataData, 'Agents', 'LaunchOverlays'), // per-launch CLI homes; reconciled and removed by LocalAgentOverlayService
    // NOTE(app-managed-dirs): pi dirs are new in this PR and freely relocatable —
    // pi resume tokens persist the pi session id, never a filesystem path.
    'feature.agents.pi.root': path.join(appUserDataData, 'Agents', '.pi'), // Cherry-owned pi coding-agent home; passed explicitly as agentDir
    'feature.agents.pi.sessions': path.join(appUserDataData, 'Agents', '.pi', 'sessions'), // Passed explicitly as sessionDir
    'feature.agents.outputs': path.join(appUserDataData, 'Agents', '.outputs'),
    'feature.agents.durable.stores': path.join(appUserDataData, 'Agents', '.durable'),
    'feature.agents.data': path.join(appUserDataData, 'Agents'), // per-agent identity + memory data
    'feature.agents.forks': path.join(appUserDataData, 'Agents', '.forks'), // owned fork snapshots; retained for Pi lineage
    'feature.agents.system_workspaces': path.join(appUserDataData, 'Agents', 'system'), // app-owned session workspaces
    'feature.agents.projects': path.join(CHERRY_HOME, 'projects'), // user-created empty project directories
    'feature.agents.workspace_icon_cache': path.join(appUserData, 'Cache', 'WorkspaceIcons'),
    'feature.agents.builtin': path.join(appRootResources, 'builtin-agents'), // bundled agent templates (read-only)
    'feature.agents.assistant.manifest.file': path.join(
      appRootResources,
      'builtin-agents',
      'cherry-assistant',
      'product-manifest.json'
    ),

    // Plugins: disposable cache, private data (`PLUGIN_DATA`), user-owned assets, immutable packages, and install staging
    'feature.plugins.cache': path.join(appUserData, 'Cache', 'Plugins'),
    'feature.plugins.data': path.join(appUserDataData, 'Plugins'),
    'feature.plugins.legacy_worktrees': path.join(appUserDataData, 'Plugins', 'builtin.vcs', 'worktrees'),
    'feature.plugins.user_assets': path.join(appUserDataData, 'PluginAssets'),
    'feature.plugins.user_assets.worktrees': path.join(CHERRY_HOME, 'worktrees'),
    'feature.plugins.user_assets.repos': path.join(CHERRY_HOME, 'repos'),
    'feature.plugins.packages': path.join(appUserDataData, 'PluginsPackages'),
    'feature.plugins.uninstalls': path.join(appUserDataData, '.plugin-uninstalls'),
    'feature.plugins.staging': path.join(appTemp, 'plugin-install'),

    // Files / Notes / Knowledgebase / AI media variant cache
    'feature.ai.media_cache': path.join(appUserData, 'Cache', 'AiMedia'),
    'feature.files.data': path.join(appUserDataData, 'Files'),
    'feature.notes.data': path.join(appUserDataData, 'Notes'),
    'feature.knowledgebase.data': path.join(appUserDataData, 'KnowledgeBase'),

    // Mini apps
    // Installed mini app packages, one directory per appId
    'feature.mini_app.packages': path.join(appUserDataData, 'MiniApps', 'packages'),
    // Rollback snapshots, PARALLEL to packages/ — `.` is a legal appId character, so a
    // snapshot held beside the install trees is also a legal appId's own directory
    'feature.mini_app.snapshots': path.join(appUserDataData, 'MiniApps', 'snapshots'),
    // Per-app data (saves), OUTSIDE the package tree — updates rename packages/<id> wholesale
    'feature.mini_app.data': path.join(appUserDataData, 'MiniApps', 'data'),
    // Publish journals, one `<appId>.json` per app
    'feature.mini_app.publish_journal': path.join(appUserDataData, 'MiniApps', '.publish-journal'),
    // Builtin packages ship INSIDE the app bundle, so this one is not under userData
    'feature.mini_app.builtin': path.join(appRootResources, 'builtin-mini-apps'),
    // Per-app activity logs, one `<appId>/activity.<day>.log` tree each — under the logs
    // directory, NOT the app's data: "clear data" must not erase what the app did
    'feature.mini_app.logs': path.join(LOGS_DIR, 'mini-apps'),

    // OCR
    'feature.ocr.tesseract': path.join(appUserData, 'tesseract'),
    // Local OCR model files (PaddleOCR / ppu-paddle-ocr, downloaded on demand)
    'feature.ocr.paddleocr': path.join(appUserDataRuntime, 'models', 'pp-ocrv6'),

    // Version log
    'feature.legacy_upgrade.cache': path.join(CHERRY_HOME, 'cache', 'legacy-upgrade'),
    'feature.version_log.file': path.join(appUserData, 'version.log'),

    // Backup restore promotion — the journal sidecar is owned by
    // src/main/data/db/restore/ (see its README.md); the staging tree's
    // content is owned by BackupService.
    // INVARIANT: the journal file must stay in the SAME directory as
    // 'app.database.file' — every journal write fsyncs their shared parent,
    // which is what makes a commit-step marker imply the DB rename is
    // durable (see restoreJournal.ts). Never relocate the two independently.
    'feature.backup.restore.file': path.join(appUserDataData, 'restore-journal.json'),
    'feature.backup.restore.staging': path.join(appUserData, 'restore-staging'),
    'feature.backup.restore.session': path.join(appUserData, 'restore-session'),

    // Stored in the profile it authorizes for reset.
    'feature.data_reset.marker_file': path.join(appUserData, 'data-reset.pending.json'),

    // Protocol deep-link (Linux .desktop entry for cherrystudio:// scheme)
    'feature.protocol.desktop_entries': path.join(os.homedir(), '.local', 'share', 'applications'),

    // Feature-owned temp dirs (all under app.temp)
    'feature.browser.import.temp': path.join(appTemp, 'browser-import'),
    'feature.backup.temp': path.join(appTemp, 'backup'),
    'feature.cli.temp': path.join(appTemp, 'cli'),
    'feature.sandbox.temp': path.join(appTemp, 'sandbox'),
    'feature.sandbox.native.builtin': path.join(
      app.getAppPath().replace(/\.asar$/, '.asar.unpacked'),
      'node_modules',
      '@microsoft',
      'mxc-sdk',
      'bin',
      process.arch
    ),
    'feature.dxt.uploads.temp': path.join(appTemp, 'dxt_uploads'),
    'feature.file_processing.temp': path.join(appTemp, 'file-processing'),
    'feature.mcp.resource_results.temp': path.join(appTemp, 'mcp-resource-results'),
    'feature.mcp.stdio_shim.temp': path.join(appUserDataRuntime, 'mcp-stdio-shim'),
    'feature.preprocess.temp': path.join(appTemp, 'preprocess'),
    'feature.pdf_translation.temp': path.join(appTemp, 'pdf-translation'),
    'feature.files.intakes': path.join(appUserDataData, 'FileIntakes'),
    'feature.voice.temp': path.join(
      appTemp,
      'voice',
      createHash('sha256').update(path.resolve(appUserData)).digest('hex')
    ),
    // Outside userData on purpose: no backup of Cherry Studio contains what was said in a meeting.
    'feature.interpretation.transcripts': path.join(CHERRY_HOME, 'live-interpreter', 'transcripts'),
    'feature.voice.activity_model_file': path.join(
      appRootResources,
      'voice',
      'silero-vad',
      'silero_vad_16k.safetensors'
    ),
    'feature.voice.helper_file': app.isPackaged
      ? process.platform === 'darwin'
        ? path.join(appExtraResources, '..', 'Helpers', voiceHelperFilename)
        : path.join(appExtraResources, 'system-speech', voiceHelperFilename)
      : path.join(
          app.getAppPath(),
          'native',
          'system-speech',
          'dist',
          'native',
          `${process.platform}-${process.arch}`,
          voiceHelperFilename
        ),
    // FileManager's `withTempCopy` escape hatch parent dir; each call mkdtemps a
    // unique sub-directory under here.
    'feature.files.tempcopy.temp': path.join(appTemp, 'files-tempcopy'),

    // -- E. v1.* — old-version data, cleanup-only and never auto-created --
    'v1.trace': path.join(CHERRY_HOME, 'trace'),
    'v1.cli.install': path.join(CHERRY_HOME, 'install'),
    'v1.database.file': path.join(appUserData, 'cherrystudio.sqlite'),
    'v1.home_config_file': path.join(CHERRY_HOME, 'config', 'config.json'),
    'v1.agents.claude': path.join(appUserData, '.claude'),

    // -- F. external.* — third-party tool paths (Cherry reads/writes, does NOT own) --
    'external.uv.user_config_file': path.join(
      isWin ? app.getPath('appData') : path.join(sysHome, '.config'),
      'uv',
      'uv.toml'
    ),
    'external.uv.system_config_file': path.join(
      isWin ? process.env.PROGRAMDATA || 'C:\\ProgramData' : '/etc',
      'uv',
      'uv.toml'
    ),
    'feature.acp.agents': isWin
      ? path.join(process.env.LOCALAPPDATA || path.join(sysHome, 'AppData', 'Local'), 'Programs', 'ACP', 'agents')
      : path.join(sysHome, '.local', 'share', 'acp', 'agents'),
    'external.acp.bin': path.join(sysHome, '.local', 'bin'),
    'external.codebuddy.web_ui_ports.file': path.join(sysHome, '.codebuddy', 'web-ui-port.json'),
    'external.cursor.sdk_auth.file': path.join(sysHome, '.cursor', 'sdk', 'auth.json'),
    'external.kiro.state.file': path.join(
      isMac ? path.join(sysHome, 'Library', 'Application Support') : path.join(sysHome, '.local', 'share'),
      'kiro-cli',
      'data.sqlite3'
    ),
    'external.antigravity.cli.file': isWin
      ? path.join(process.env.LOCALAPPDATA || path.join(sysHome, 'AppData', 'Local'), 'agy', 'bin', 'agy.exe')
      : path.join(sysHome, '.local', 'bin', 'agy'),
    'external.antigravity.conversations': path.join(sysHome, '.gemini', 'antigravity-cli', 'conversations'),
    'external.antigravity.brain': path.join(sysHome, '.gemini', 'antigravity-cli', 'brain'),
    'external.xdg.config': path.join(sysHome, '.config'),
    'external.windows.roaming': path.join(sysHome, 'AppData', 'Roaming'),
    'external.omp.config': path.join(sysHome, '.omp'),
    'external.omp.agent': path.join(sysHome, '.omp', 'agent'),
    'external.zcode_acp.config': path.join(sysHome, '.config', 'zcode-acp'),
    'external.glm_acp.config': path.join(sysHome, '.config', 'glm-acp-agent'),
    'external.cline.data': path.join(sysHome, '.cline', 'data'),
    'external.kilo.config': path.join(sysHome, '.config', 'kilo'),
    'external.mimocode.config': path.join(sysHome, '.config', 'mimocode'),
    'external.goose.config': isWin
      ? path.join(sysHome, 'AppData', 'Roaming', 'Block', 'goose', 'config')
      : path.join(sysHome, '.config', 'goose'),
    'external.devin.config': isWin
      ? path.join(sysHome, 'AppData', 'Roaming', 'devin')
      : path.join(sysHome, '.config', 'devin'),
    'external.trae.installation': path.join(
      process.env.XDG_DATA_HOME || path.join(sysHome, '.local', 'share'),
      'traecli'
    ),
    'external.trae.config': isWin
      ? path.join(sysHome, 'AppData', 'Roaming', 'trae_cli')
      : isMac
        ? path.join(sysHome, 'Library', 'Application Support', 'trae_cli')
        : path.join(sysHome, '.config', 'trae_cli'),
    'external.agents.skills': path.join(sysHome, '.agents', 'skills'),
    'external.opencode.data': path.join(process.env.XDG_DATA_HOME || path.join(sysHome, '.local', 'share'), 'opencode'),
    'external.workbuddy.home': process.env.WORKBUDDY_CONFIG_DIR || path.join(sysHome, '.workbuddy'),
    'external.codex.home': process.env.CODEX_HOME || path.join(sysHome, '.codex'),
    'external.claude.config': path.join(sysHome, '.claude'),
    'external.claude.projects': path.join(process.env.CLAUDE_CONFIG_DIR || path.join(sysHome, '.claude'), 'projects'),
    'external.browser.chrome': isMac
      ? path.join(sysHome, 'Library/Application Support/Google/Chrome')
      : isWin
        ? path.join(process.env.LOCALAPPDATA || path.join(sysHome, 'AppData/Local'), 'Google/Chrome/User Data')
        : path.join(process.env.XDG_CONFIG_HOME || path.join(sysHome, '.config'), 'google-chrome'),
    'external.browser.edge': isMac
      ? path.join(sysHome, 'Library/Application Support/Microsoft Edge')
      : isWin
        ? path.join(process.env.LOCALAPPDATA || path.join(sysHome, 'AppData/Local'), 'Microsoft/Edge/User Data')
        : path.join(process.env.XDG_CONFIG_HOME || path.join(sysHome, '.config'), 'microsoft-edge'),
    'external.browser.brave': isMac
      ? path.join(sysHome, 'Library/Application Support/BraveSoftware/Brave-Browser')
      : isWin
        ? path.join(
            process.env.LOCALAPPDATA || path.join(sysHome, 'AppData/Local'),
            'BraveSoftware/Brave-Browser/User Data'
          )
        : path.join(process.env.XDG_CONFIG_HOME || path.join(sysHome, '.config'), 'BraveSoftware/Brave-Browser'),
    'external.browser.vivaldi': isMac
      ? path.join(sysHome, 'Library/Application Support/Vivaldi')
      : isWin
        ? path.join(process.env.LOCALAPPDATA || path.join(sysHome, 'AppData/Local'), 'Vivaldi/User Data')
        : path.join(process.env.XDG_CONFIG_HOME || path.join(sysHome, '.config'), 'vivaldi'),
    'external.browser.opera': isMac
      ? path.join(sysHome, 'Library/Application Support/com.operasoftware.Opera')
      : isWin
        ? path.join(process.env.APPDATA || path.join(sysHome, 'AppData/Roaming'), 'Opera Software/Opera Stable')
        : path.join(process.env.XDG_CONFIG_HOME || path.join(sysHome, '.config'), 'opera'),
    'external.browser.chromium': isMac
      ? path.join(sysHome, 'Library/Application Support/Chromium')
      : isWin
        ? path.join(process.env.LOCALAPPDATA || path.join(sysHome, 'AppData/Local'), 'Chromium/User Data')
        : path.join(process.env.XDG_CONFIG_HOME || path.join(sysHome, '.config'), 'chromium'),
    'external.browser.dia': path.join(sysHome, 'Library/Application Support/Dia/User Data'),
    'external.browser.comet': isWin
      ? path.join(process.env.LOCALAPPDATA || path.join(sysHome, 'AppData/Local'), 'Perplexity/Comet/User Data')
      : path.join(sysHome, 'Library/Application Support/Comet'),
    'external.browser.firefox': isMac
      ? path.join(sysHome, 'Library/Application Support/Firefox/Profiles')
      : isWin
        ? path.join(process.env.APPDATA || path.join(sysHome, 'AppData/Roaming'), 'Mozilla/Firefox/Profiles')
        : path.join(sysHome, '.mozilla/firefox'),
    'external.openclaw.config': path.join(sysHome, '.openclaw'),
    'external.kimi.home': path.join(sysHome, '.kimi-code'),
    'external.qwen.projects': path.join(sysHome, '.qwen', 'projects'),
    'external.deepseek_harness.config': path.join(sysHome, '.dsh'),
    'external.grok.version_file': path.join(sysHome, '.grok', 'version.json'),
    'external.hermes.default_home': isWin
      ? path.join(process.env.LOCALAPPDATA?.trim() || path.join(sysHome, 'AppData', 'Local'), 'hermes')
      : path.join(sysHome, '.hermes'),
    // Nested ternary (not object literal) to satisfy file-level ESLint constraint
    'external.obsidian.config_file': isWin
      ? path.join(app.getPath('appData'), 'obsidian', 'obsidian.json')
      : isMac
        ? path.join(sysHome, 'Library', 'Application Support', 'obsidian', 'obsidian.json')
        : path.join(sysHome, '.config', 'obsidian', 'obsidian.json')
  } as const)
}

/** Compile-time type derived from the builder's return type. */
export type PathMap = ReturnType<typeof buildPathRegistry>

/** String-literal union of all registered path keys. */
export type PathKey = keyof PathMap

// -- Auto-ensure configuration --
// Application.getPath() auto-creates directories on first access.
// Keys ending with 'file' → ensure parent dir; others → ensure dir itself.
// Directory keys MUST NOT end with 'file' (see README).

/** Auto-derived top-level namespace union. */
type TopNamespace = PathKey extends `${infer Head}.${string}` ? Head : never

/** NO_ENSURE entry: exact PathKey or namespace prefix like `'sys.'`. */
type NoEnsureEntry = PathKey | `${TopNamespace}.`

/**
 * Keys that opt out of auto-ensure: OS dirs (`sys.*`), third-party
 * paths (`external.*`), read-only build artifacts, and paths whose owning
 * runtime must control materialization separately from database writes.
 * Type-checked — typos or stale keys fail at compile time.
 */
const NO_ENSURE = [
  'app.session.partitions',
  'feature.acp.agents',
  'feature.agents.command_parser_assets',
  'feature.agents.remote_avatar_assets',
  'feature.agents.local_avatar_sources',
  'feature.agents.pi.sessions',
  'feature.agents.durable.stores',
  // Namespace prefixes
  'sys.',
  'external.',
  'v1.',
  // Individual read-only keys (build artifacts)
  'app.root',
  'app.install',
  'app.exe_file',
  'app.portable_executable',
  'app.extra_resources',
  'feature.voice.activity_model_file',
  'feature.voice.helper_file',
  'feature.terminal.scope_helper_file',
  'feature.terminal.ghostty',
  'feature.terminal.integration',
  'feature.external_app.native_file',
  'app.root.resources',
  'app.root.resources.scripts',
  'app.root.resources.binaries',
  'feature.selection.native_panel_file',
  'app.utility_process',
  'app.session.webview',
  'feature.backup.restore.session',
  'app.database.migrations',
  'feature.provider_registry.data',
  'feature.computer_use.runtime',
  'feature.pdfjs.cmaps',
  'feature.pdfjs.standard_fonts',
  'feature.webview.preload_file',
  'feature.mcp.app_preload_file',
  'feature.code_cli.skills.builtin',
  'feature.agents.builtin',
  'feature.agents.assistant.manifest.file',
  'feature.agents.skills.builtin',
  'feature.mini_app.builtin',
  'feature.sandbox.native.builtin',
  'feature.binary.data.cache',
  'feature.binary.data.npm_cache',
  'feature.binary.data.aube_metadata_cache',
  'feature.binary.data.uv_cache',
  'feature.binary.powershell',
  // AgentSessionService stores this path through DataApi. The runtime creates
  // the concrete session directory later, keeping database writes filesystem-free.
  'feature.agents.system_workspaces',
  // Created, for the user's account only, with the first transcript that someone agreed to keep.
  'feature.interpretation.transcripts',
  // Materialized lazily only when the user creates an empty project inside it.
  'feature.agents.projects',
  // Only the icon cache writer creates this directory. A lookup must stay read-only.
  'feature.agents.workspace_icon_cache',
  // Claude Code owns materialization of its transcript store.
  'feature.agents.claude.projects',
  // Plugin path roots; each plugin materializes its own `<pluginId>` subdirectory on demand.
  'feature.plugins.cache',
  'feature.plugins.data',
  'feature.plugins.legacy_worktrees',
  'feature.plugins.user_assets',
  'feature.plugins.user_assets.worktrees',
  'feature.plugins.user_assets.repos',
  'feature.plugins.packages',
  'feature.plugins.uninstalls',
  'feature.plugins.staging'
] as const satisfies readonly NoEnsureEntry[]

/** Whether Application.getPath() should auto-create the directory for this key. */
export function shouldAutoEnsure(key: PathKey): boolean {
  return !NO_ENSURE.some((entry) => (entry.endsWith('.') ? key.startsWith(entry) : key === entry))
}
