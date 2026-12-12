import fs from 'node:fs'
import path from 'node:path'

import matter from 'gray-matter'
import { describe, expect, it } from 'vitest'

import { CODE_CLI_IDS } from '@shared/data/preference/preferenceTypes'
import { CODE_CLI_TOOL_PRESET_BY_EXECUTABLE, CODE_CLI_TOOL_PRESETS } from '@shared/data/presets/codeCliTools'
import { codeCliRequestSchemas } from '@shared/ipc/schemas/codeCli'
import { CodeCli } from '@shared/types/codeCli'

const EXPECTED_SKILL_COMMANDS: Record<CodeCli, string> = {
  [CodeCli.CLAUDE_CODE]: 'claude -p "<prompt>" --output-format json',
  [CodeCli.OPENAI_CODEX]: 'codex exec "<prompt>" --json',
  [CodeCli.OPEN_CODE]: 'opencode run "<prompt>" --format json',
  [CodeCli.ANTIGRAVITY_CLI]: 'agy -p "<prompt>" --output-format json',
  [CodeCli.OPENCLAW]: 'openclaw agent --local --agent main --message "<prompt>" --json --timeout 600',
  [CodeCli.DEEPSEEK_HARNESS]: 'dsh --profile headless "<prompt>"',
  [CodeCli.QWEN_CODE]: 'qwen -p "<prompt>" --output-format json',
  [CodeCli.KIMI_CODE]: 'kimi -p "<prompt>" --output-format stream-json',
  [CodeCli.QODER_CLI]: 'qoderclicn -p "<prompt>" -o json --no-session-persistence',
  [CodeCli.GITHUB_COPILOT_CLI]: 'copilot -p "<prompt>" -s --output-format json --no-ask-user',
  [CodeCli.PI]: 'pi --mode json --no-session "<prompt>"',
  [CodeCli.OMP]: 'omp --mode json --no-session "<prompt>"',
  [CodeCli.HERMES]: 'hermes -z "<prompt>"',
  [CodeCli.MINIMAX_CODE]: 'mcode exec "<prompt>"'
}

const EXPECTED_SKILL_CAVEATS: Partial<Record<CodeCli, string[]>> = {
  [CodeCli.ANTIGRAVITY_CLI]: ['auto-approved by default', 'disposable or read-only copy'],
  [CodeCli.OPENCLAW]: ['exits zero', 'payload'],
  [CodeCli.DEEPSEEK_HARNESS]: ['persistent session', 'write to the workspace'],
  [CodeCli.KIMI_CODE]: ['automatically approves', 'read-only copy', 'KIMI_CODE_HOME', 'sandbox_permissions'],
  [CodeCli.QODER_CLI]: ['qoderclicn', 'is_error'],
  [CodeCli.PI]: ['no tool-approval prompt', '--tools read,grep,find,ls'],
  [CodeCli.HERMES]: ['YOLO', 'exit two']
}

describe('Code CLI acquisition catalog', () => {
  it('rejects retired Gemini launch and config requests while preserving stored preference keys', () => {
    expect(CODE_CLI_TOOL_PRESET_BY_EXECUTABLE.gemini).toBeUndefined()
    expect(
      codeCliRequestSchemas['code_cli.run'].input.safeParse({
        mode: 'own-login',
        cliTool: 'gemini-cli',
        directory: '/tmp/project'
      }).success
    ).toBe(false)
    expect(
      codeCliRequestSchemas['code_cli.write_config'].input.safeParse({
        cliTool: 'gemini-cli',
        files: [{ target: 'gemini-settings', content: '{}' }]
      }).success
    ).toBe(false)
    expect(CODE_CLI_IDS).toContain('gemini-cli')
  })

  it('covers every CodeCli id exactly once', () => {
    expect(new Set(CODE_CLI_TOOL_PRESETS.map((preset) => preset.id))).toEqual(new Set(Object.values(CodeCli)))
  })

  it('assigns every CLI a unique bundled skill folder', () => {
    const skillPresets = CODE_CLI_TOOL_PRESETS.filter((preset) => preset.skillFolderName)
    const folderNames = skillPresets.map((preset) => preset.skillFolderName!)
    expect(new Set(folderNames).size).toBe(skillPresets.length)
    expect(folderNames.every((folderName) => /^code-mate-[a-z0-9-]+$/.test(folderName))).toBe(true)
    expect(new Set(skillPresets.map((preset) => preset.skillNamespace)).size).toBe(skillPresets.length)
  })

  it('bundles exactly one valid skill for every CLI preset', () => {
    const skillsRoot = path.resolve(process.cwd(), 'resources/code-cli-skills')
    const bundledFolders = fs
      .readdirSync(skillsRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort()
    expect(bundledFolders).toEqual(
      CODE_CLI_TOOL_PRESETS.flatMap((preset) => (preset.skillFolderName ? [preset.skillFolderName] : [])).sort()
    )

    for (const preset of CODE_CLI_TOOL_PRESETS) {
      if (!preset.skillFolderName) continue
      const skillPath = path.join(skillsRoot, preset.skillFolderName, 'SKILL.md')
      const source = fs.readFileSync(skillPath, 'utf8')
      const parsed = matter(source)

      expect(parsed.data.name, preset.id).toBe(preset.skillFolderName)
      expect(parsed.data.description, preset.id).toMatch(/\. Use when /)
      expect(source.split(/\r?\n/).length, preset.id).toBeLessThan(100)
      expect(source, preset.id).toContain(`command -v ${preset.executable}`)
      expect(source, preset.id).toContain(EXPECTED_SKILL_COMMANDS[preset.id])
      expect(source, preset.id).toContain('Code Mate')
      expect(source, preset.id).toContain('Never request, read, print, or copy credentials.')
      expect(source, preset.id).toContain('timeout')
      expect(source, preset.id).toMatch(/explicitly request(?:s|ed)? workspace changes/)
      expect(source, preset.id).toContain('Example:')

      for (const caveat of EXPECTED_SKILL_CAVEATS[preset.id] ?? []) {
        expect(source, preset.id).toContain(caveat)
      }
    }
  })

  it('builds a mise recipe that matches the declared backend', () => {
    for (const preset of CODE_CLI_TOOL_PRESETS) {
      const expected = preset.install === 'registry' ? preset.executable : `${preset.install}:${preset.packageName}`
      expect(preset.miseTool.split('[')[0], preset.id).toBe(expected)
    }
  })

  it('installs Qwen Code from its GitHub release, which is the only 1.0 channel', () => {
    const qwen = CODE_CLI_TOOL_PRESETS.find((preset) => preset.id === CodeCli.QWEN_CODE)
    // The npm package stops at 0.27.x, so the 1.0 line is reachable only
    // through the release artifacts.
    expect(qwen?.install).toBe('github')
    expect(qwen?.miseTool).toBe('github:QwenLM/qwen-code')
    // 1.0 ships as a prerelease, and the query has to stay on the 1.x line
    // because the github backend orders releases by creation date.
    expect(qwen?.misePrerelease).toBe(true)
    expect(qwen?.latestVersionPrefix).toBe('1')
  })
})
