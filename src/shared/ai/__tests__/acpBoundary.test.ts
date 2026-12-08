import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'

import { describe, expect, it } from 'vitest'

import {
  LOCAL_AGENT_PRESETS,
  LocalAgentSlashCommandUiSchema,
  LocalRuntimeCapabilitiesSchema,
  PROTOCOL_CAPABILITIES
} from '../localAgent'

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

describe('ACP encapsulation boundary invariants', () => {
  const repoSrc = path.resolve(__dirname, '../../../')

  it('covers every preset protocol in closed PROTOCOL_CAPABILITIES and validates preset schemas', () => {
    const protocols = new Set(LOCAL_AGENT_PRESETS.map((preset) => preset.protocol))
    for (const protocol of protocols) {
      expect(LocalRuntimeCapabilitiesSchema.parse(PROTOCOL_CAPABILITIES[protocol])).toBeDefined()
    }
    for (const preset of LOCAL_AGENT_PRESETS) {
      if (preset.slashCommandUi) {
        expect(LocalAgentSlashCommandUiSchema.parse(preset.slashCommandUi)).toBeDefined()
      }
      if (preset.runtimeCapabilities) {
        expect(
          LocalRuntimeCapabilitiesSchema.parse({
            ...PROTOCOL_CAPABILITIES[preset.protocol],
            ...preset.runtimeCapabilities
          })
        ).toBeDefined()
      }
    }
  })

  it('keeps @cherrystudio/agent-runtime-*-acp packages out of Renderer production modules', () => {
    const rendererFiles = collectProductionSourceFiles(path.join(repoSrc, 'renderer'))
    const violations = rendererFiles.filter((file) =>
      /@cherrystudio\/agent-runtime-[^'"]*-acp/.test(readFileSync(file, 'utf8'))
    )
    expect(violations).toEqual([])
  })

  it('keeps protocol === acp branching out of Renderer, AgentSession orchestration, and auth/CLI dispatchers', () => {
    const checkedFiles = [
      ...collectProductionSourceFiles(path.join(repoSrc, 'renderer')),
      ...collectProductionSourceFiles(path.join(repoSrc, 'main/ai/agentSession')),
      path.join(repoSrc, 'main/services/LocalAgentAuthService.ts'),
      path.join(repoSrc, 'main/services/codeCli/localAgentCli.ts'),
      path.join(repoSrc, 'main/services/codeCli/cliAuth.ts')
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
})
