import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'

import { describe, expect, it } from 'vitest'

import { CodeCli } from '@shared/types/codeCli'

import { getLocalRuntimeCapabilities, LOCAL_AGENT_PRESETS, LocalRuntimeCapabilitiesSchema } from '../localAgent'
import { getLocalAgentModelSupport } from '../localAgentModel'

function collectProductionSourceFiles(rootDir: string): string[] {
  const entries = readdirSync(rootDir, { withFileTypes: true })
  const files: string[] = []
  for (const entry of entries) {
    const fullPath = path.join(rootDir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === '__tests__' || entry.name === '__mocks__') continue
      files.push(...collectProductionSourceFiles(fullPath))
    } else if (
      (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) &&
      !entry.name.endsWith('.test.ts') &&
      !entry.name.endsWith('.test.tsx')
    ) {
      files.push(fullPath)
    }
  }
  return files
}

describe('ACP encapsulation and runtime architecture boundary invariants', () => {
  const repoSrc = path.resolve(__dirname, '../../../')

  it('validates static runtime capabilities across all presets without legacy override or UI bags', () => {
    for (const preset of LOCAL_AGENT_PRESETS) {
      const capabilities = LocalRuntimeCapabilitiesSchema.parse(getLocalRuntimeCapabilities(preset.id))
      expect(capabilities).toBeDefined()
      if (preset.retired || preset.protocol === 'cursor') {
        expect(capabilities.fork).toBe('unavailable')
        expect(capabilities.forkTurn).toBe('unavailable')
      } else if (preset.protocol === 'claude' || preset.protocol === 'codex') {
        expect(capabilities.fork).toBe('available')
        expect(capabilities.forkTurn).toBe('available')
      } else {
        expect(capabilities.fork).toBe('if-advertised')
        expect(capabilities.forkTurn).toBe('if-advertised')
      }
      expect('runtimeCapabilities' in preset).toBe(false)
      expect('slashCommandUi' in preset).toBe(false)
    }
  })

  it('resolves every CodeCli enum member to a declared modelSupport descriptor', () => {
    for (const cliTool of Object.values(CodeCli)) {
      expect(getLocalAgentModelSupport(cliTool)).toBeDefined()
    }
  })

  it('keeps @cherrystudio/agent-runtime-*-acp and @anthropic-ai/claude-agent-sdk out of Renderer production modules', () => {
    const rendererFiles = collectProductionSourceFiles(path.join(repoSrc, 'renderer'))
    const violations = rendererFiles.filter((file) => {
      const content = readFileSync(file, 'utf8')
      return /@cherrystudio\/agent-runtime-[^'"]*-acp/.test(content) || /@anthropic-ai\/claude-agent-sdk/.test(content)
    })
    expect(violations).toEqual([])
  })

  it('keeps removed legacy tool translation and descriptor maps out of production code', () => {
    const rendererFiles = collectProductionSourceFiles(path.join(repoSrc, 'renderer'))
    const rendererViolations = rendererFiles.filter((file) => {
      const content = readFileSync(file, 'utf8')
      return /\b(?:ExternalTool|PI_AGENT_TRANSPORT|CHERRY_RUNTIME_TOOL_RENDER_NAMES|codeCliForLocalAgent|CLI_TOOL_PROVIDER_MAP)\b/.test(
        content
      )
    })
    expect(rendererViolations).toEqual([])

    const sharedAndMainViolations = collectProductionSourceFiles(repoSrc).filter((file) => {
      const content = readFileSync(file, 'utf8')
      return /\b(?:LOCAL_CLI_MODEL_ENDPOINTS|PROTOCOL_CAPABILITIES)\b/.test(content)
    })
    expect(sharedAndMainViolations).toEqual([])
  })

  it('keeps protocol === acp branching out of Renderer, AgentSession orchestration, and auth/CLI dispatchers', () => {
    const checkedFiles = [
      ...collectProductionSourceFiles(path.join(repoSrc, 'renderer')),
      ...collectProductionSourceFiles(path.join(repoSrc, 'main/ai/agentSession')),
      path.join(repoSrc, 'main/services/localRuntime/LocalAgentAuthService.ts'),
      path.join(repoSrc, 'main/services/localRuntime/localAgentCli.ts'),
      path.join(repoSrc, 'main/services/localRuntime/cliAuth.ts')
    ]
    const violations = checkedFiles.filter((file) => {
      const content = readFileSync(file, 'utf8')
      return /(?:===|!==)\s*['"]acp['"]/.test(content)
    })
    expect(violations).toEqual([])
  })

  it('keeps ACP permission sentinel constants and acpMethodId confined to src/main/ai/runtime/acp/', () => {
    const acpRoot = path.join(repoSrc, 'main/ai/runtime/acp') + path.sep
    const forbidden =
      /\b(?:ACP_HOST_PERMISSION_MODE_ID|ACP_NATIVE_PLAN_VALUE|ACP_LAUNCH_PERMISSION_ID|ACP_LAUNCH_BYPASS_VALUE|acpMethodId)\b/
    const violations = collectProductionSourceFiles(repoSrc).filter((file) => {
      if (file.startsWith(acpRoot)) return false
      return forbidden.test(readFileSync(file, 'utf8'))
    })
    expect(violations).toEqual([])
  })

  it('keeps slashCommandsTool preset-agnostic with zero hardcoded preset branches', () => {
    const source = readFileSync(
      path.join(repoSrc, 'renderer/components/composer/tools/definitions/slashCommandsTool.tsx'),
      'utf8'
    )
    expect(source).not.toMatch(/antigravity/i)
  })

  it('removes src/shared/ai/externalPart.ts and external/acp data part schemas from uiParts.ts', () => {
    expect(existsSync(path.join(repoSrc, 'shared/ai/externalPart.ts'))).toBe(false)
    const uiPartsSource = readFileSync(path.join(repoSrc, 'shared/data/types/uiParts.ts'), 'utf8')
    expect(uiPartsSource).not.toMatch(
      /['"](?:external-content|agent-session-message|acp-content|acp-session-message)['"]/
    )
  })
})
