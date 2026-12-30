import path from 'node:path'

import { app } from 'electron'

import { application } from '@application'
import { loggerService } from '@logger'
import { skillService } from '@main/ai/skills/SkillService'
import { toAsarUnpackedPath } from '@main/utils/asar'
import { CODE_CLI_TOOL_PRESETS, type CodeCliToolPreset } from '@shared/data/presets/codeCliTools'
import type { BinaryToolSnapshot } from '@shared/types/binary'

const logger = loggerService.withContext('CodeMate')

// CLI availability owns installation. The plugin switch only controls exposure, preserving Agent choices.
export async function reconcileCliSkills(): Promise<void> {
  for (const [folder, namespace] of [
    ['code-mate-gemini', 'code-cli:gemini-cli'],
    ['code-mate-claude-code', 'code-cli:claude-code'],
    ['code-mate-codex', 'code-cli:openai-codex'],
    ['code-mate-opencode', 'code-cli:opencode']
  ]) {
    await skillService.uninstallBuiltinSkill(folder, namespace).catch((error) => {
      logger.warn('Failed to remove retired Code CLI skill', { folder, error })
    })
  }
  const snapshots = await application
    .get('BinaryManager')
    .getToolSnapshots(CODE_CLI_TOOL_PRESETS.map((preset) => preset.executable))

  for (const preset of CODE_CLI_TOOL_PRESETS) {
    const snapshot = snapshots[preset.executable]
    if (!snapshot) continue
    try {
      await reconcileCliSkill(preset, snapshot)
    } catch (error) {
      logger.warn('Failed to reconcile Code CLI skill', {
        cliTool: preset.id,
        error: error instanceof Error ? error.message : String(error)
      })
    }
  }
}

export async function installCliSkill(preset: CodeCliToolPreset): Promise<void> {
  if (!preset.skillFolderName || !preset.skillNamespace) return
  const sourcePath = path.join(
    toAsarUnpackedPath(application.getPath('feature.code_cli.skills.builtin')),
    preset.skillFolderName
  )
  await skillService.syncBuiltinSkill(preset.skillFolderName, sourcePath, app.getVersion(), preset.skillNamespace)
}

export async function reconcileCliSkill(preset: CodeCliToolPreset, snapshot: BinaryToolSnapshot): Promise<void> {
  if (!preset.skillFolderName || !preset.skillNamespace) return
  if (snapshot.availability.source !== 'none') {
    await installCliSkill(preset)
    return
  }
  if (snapshot.application?.status === 'absent') {
    await skillService.uninstallBuiltinSkill(preset.skillFolderName, preset.skillNamespace)
  }
}
