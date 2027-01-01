import { antigravityCli } from '@cherrystudio/agent-runtime-antigravity-acp/cli'
import { claudeCli } from '@cherrystudio/agent-runtime-claude-code/cli'
import { codexCli } from '@cherrystudio/agent-runtime-codex/cli'
import { piCli } from '@cherrystudio/agent-runtime-pi-acp/cli'
import { CodeCli } from '@shared/types/codeCli'

/** Canonical acquisition facts for a Code CLI tool. */
export interface CodeCliToolPreset {
  id: CodeCli
  executable: string
  skillFolderName?: string
  skillNamespace?: `code-cli:${CodeCli}`
  packageName: string
  install: 'registry' | 'npm' | 'pipx' | 'aqua' | 'github'
  /** Retained for detecting and removing existing managed installations. */
  miseTool: string
  pipxExtras?: readonly string[]
  misePrerelease?: boolean
  /**
   * Version prefix the latest-version query is scoped to, appended to the mise
   * tool as `@<prefix>`. The github backend returns releases in creation order
   * rather than semver order, so an unprefixed "latest" resolves to whichever
   * release was created last — a patch of an older line can outrank a newer
   * major's prerelease. A prefix keeps the query on the intended line.
   */
  latestVersionPrefix?: string
  /** Use npm CLI when mise's embedded installer cannot install this package. */
  miseNpmShellOut?: boolean
  /**
   * Install timeout override in ms. Defaults to the shared install budget.
   * DSH resolves ~455 packages (~12 min for resolution alone), so a truncated
   * download leaves a peer-less tree that reports success (#19313).
   */
  installTimeoutMs?: number
  /** Exact npm packages whose lifecycle scripts mise may run during installation. */
  npmAllowBuilds?: readonly string[]
  /**
   * A peer this tool needs at runtime but whose absence an install still reports
   * as success, named as `peer` resolved from `host`'s own entry point.
   */
  requiredPeer?: { host: string; peer: string }
}

type CodeCliToolDefinition = Omit<CodeCliToolPreset, 'miseTool' | 'skillNamespace'>

function defineCodeCliTool({ pipxExtras, ...definition }: CodeCliToolDefinition): Readonly<CodeCliToolPreset> {
  const packageTool =
    definition.install === 'registry' ? definition.executable : `${definition.install}:${definition.packageName}`
  const extras = definition.install === 'pipx' && pipxExtras?.length ? pipxExtras.join(',') : ''
  return Object.freeze({
    ...definition,
    ...(pipxExtras?.length ? { pipxExtras } : {}),
    ...(definition.skillFolderName ? { skillNamespace: `code-cli:${definition.id}` as const } : {}),
    miseTool: extras ? `${packageTool}[extras=${extras}]` : packageTool
  })
}

/**
 * Single source of truth for executable names, npm packages, and mise install
 * specs used by both main and renderer processes.
 */
export const CODE_CLI_TOOL_PRESETS = Object.freeze([
  defineCodeCliTool({
    id: CodeCli.CLAUDE_CODE,
    executable: claudeCli.executable,
    packageName: claudeCli.npmPackage,
    install: 'registry'
  }),
  defineCodeCliTool({
    id: CodeCli.OPENAI_CODEX,
    executable: codexCli.executable,
    packageName: codexCli.npmPackage,
    install: 'registry'
  }),
  defineCodeCliTool({
    id: CodeCli.OPEN_CODE,
    executable: 'opencode',
    packageName: 'opencode-ai',
    install: 'registry'
  }),
  defineCodeCliTool({
    id: CodeCli.ANTIGRAVITY_CLI,
    executable: antigravityCli.executable,
    skillFolderName: 'code-mate-antigravity',
    packageName: antigravityCli.managedPackage,
    install: 'aqua'
  }),
  defineCodeCliTool({
    id: CodeCli.OPENCLAW,
    executable: 'openclaw',
    skillFolderName: 'code-mate-openclaw',
    packageName: 'openclaw',
    install: 'npm'
  }),
  defineCodeCliTool({
    id: CodeCli.DEEPSEEK_HARNESS,
    executable: 'dsh',
    skillFolderName: 'code-mate-deepseek-harness',
    packageName: '@deepseek-ai/dsh',
    install: 'npm',
    misePrerelease: true,
    // mise 2026.7.14 aube exceeds its 16-pass fixed-point limit on DSH's recursive peer graph.
    miseNpmShellOut: true,
    // 30 min: the recursive peer graph needs ~12 min for resolution alone;
    // a 15 min budget truncates downloads on Windows + AV and drops dsh-scope.
    installTimeoutMs: 30 * 60_000,
    // dsh-scope is nowhere a real dependency, only a transitive peer, so an install
    // reports success without it (#19313).
    requiredPeer: { host: '@deepseek-ai/dsh-agent-loop', peer: '@deepseek-ai/dsh-scope' }
  }),
  defineCodeCliTool({
    id: CodeCli.QWEN_CODE,
    executable: 'qwen',
    skillFolderName: 'code-mate-qwen-code',
    packageName: 'QwenLM/qwen-code',
    install: 'github',
    // Qwen Code 1.0 ships as a GitHub release artifact only — the npm package
    // stops at 0.27.x, so the npm backend can never reach the 1.0 line.
    latestVersionPrefix: '1',
    // 1.0 is published as a prerelease (v1.0.0-preview.1), so the query has to
    // opt into prereleases and ignore the release-age cutoff.
    misePrerelease: true
  }),
  defineCodeCliTool({
    id: CodeCli.KIMI_CODE,
    executable: 'kimi',
    skillFolderName: 'code-mate-kimi-code',
    packageName: '@moonshot-ai/kimi-code',
    install: 'npm'
  }),
  defineCodeCliTool({
    id: CodeCli.QODER_CLI,
    executable: 'qoderclicn',
    skillFolderName: 'code-mate-qoder',
    packageName: '@qodercn-ai/qoderclicn',
    install: 'npm'
  }),
  defineCodeCliTool({
    id: CodeCli.GITHUB_COPILOT_CLI,
    executable: 'copilot',
    skillFolderName: 'code-mate-github-copilot',
    packageName: '@github/copilot',
    install: 'npm'
  }),
  defineCodeCliTool({
    id: CodeCli.PI,
    executable: piCli.executable,
    skillFolderName: 'code-mate-pi',
    packageName: piCli.npmPackage,
    install: 'npm'
  }),
  defineCodeCliTool({
    id: CodeCli.OMP,
    executable: 'omp',
    skillFolderName: 'code-mate-omp',
    packageName: '@oh-my-pi/pi-coding-agent',
    install: 'npm'
  }),
  defineCodeCliTool({
    id: CodeCli.HERMES,
    executable: 'hermes',
    skillFolderName: 'code-mate-hermes',
    packageName: 'hermes-agent',
    // Legacy managed-install identity; new system installs use the official source installer.
    install: 'pipx',
    pipxExtras: ['web']
  }),
  defineCodeCliTool({
    id: CodeCli.MINIMAX_CODE,
    executable: 'mcode',
    skillFolderName: 'code-mate-minimax-code',
    packageName: '@minimax-ai/code',
    install: 'npm',
    // The optional better-sqlite3 dependency builds from source via lifecycle scripts.
    npmAllowBuilds: ['@minimax-ai/code', 'better-sqlite3']
  })
] as const satisfies readonly Readonly<CodeCliToolPreset>[])

export const CODE_CLI_TOOL_PRESET_MAP = Object.freeze(
  Object.fromEntries(CODE_CLI_TOOL_PRESETS.map((preset) => [preset.id, preset])) as Record<
    CodeCli,
    Readonly<CodeCliToolPreset>
  >
)

export const CODE_CLI_TOOL_PRESET_BY_EXECUTABLE = Object.freeze(
  Object.assign(
    Object.create(null),
    Object.fromEntries(CODE_CLI_TOOL_PRESETS.map((preset) => [preset.executable, preset]))
  ) as Readonly<Record<string, (typeof CODE_CLI_TOOL_PRESETS)[number] | undefined>>
)
