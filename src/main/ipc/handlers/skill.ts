import { shell } from 'electron'

import { application } from '@application'
import { loggerService } from '@logger'
import { skillService } from '@main/ai/skills/SkillService'
import { listMarketplaceSkills } from '@main/features/plugins'
import { t } from '@main/i18n'
import { PluginError } from '@main/utils/markdownParser'
import { SkillImportError, SkillRemoteUpdateError } from '@main/utils/skillErrors'
import { IpcError } from '@shared/ipc/errors/IpcError'
import type { skillRequestSchemas } from '@shared/ipc/schemas/skill'
import type { IpcHandlersFor } from '@shared/ipc/types'
import { AbsoluteFilePathSchema } from '@shared/types/file'
import type { SkillImportFailureCode, SkillResult } from '@shared/types/skill'

const logger = loggerService.withContext('skillHandlers')

interface LocalImportFailure {
  code: string
  message: string
  targetPath?: string
}

function describeLocalImportFailure(error: unknown, kind: 'zip' | 'directory'): LocalImportFailure | null {
  if (error instanceof SkillImportError) {
    switch (error.code) {
      case 'INVALID_ZIP_FILE':
        return { code: error.code, message: t('skill.import.invalid_zip_file') }
      case 'DIRECTORY_NOT_FOUND':
        return { code: error.code, message: t('skill.import.directory_not_found') }
      case 'SKILL_DIRECTORY_NOT_FOUND':
        return {
          code: error.code,
          message:
            kind === 'zip' ? t('skill.import.zip_missing_skill_md') : t('skill.import.directory_missing_skill_md')
        }
    }
  }
  if (error instanceof PluginError && error.type === 'FILE_NOT_FOUND') {
    return {
      code: error.type,
      message: kind === 'zip' ? t('skill.import.zip_missing_skill_md') : t('skill.import.directory_missing_skill_md'),
      targetPath: error.path
    }
  }
  return null
}

function describeBatchFailure(code: SkillImportFailureCode): string {
  switch (code) {
    case 'invalid_zip_file':
      return t('skill.import.invalid_zip_file')
    case 'directory_not_found':
      return t('skill.import.directory_not_found')
    case 'zip_missing_skill_md':
      return t('skill.import.zip_missing_skill_md')
    case 'directory_missing_skill_md':
      return t('skill.import.directory_missing_skill_md')
    case 'invalid_input':
      return t('skill.import.batch_invalid')
    case 'builtin_target':
    case 'ambiguous_folder':
    case 'disk_occupancy':
      return t('skill.import.batch_blocked')
    case 'stale_plan':
      return t('skill.import.batch_stale')
    case 'dependency_failed':
      return t('skill.import.batch_dependency')
    case 'recovery_failed':
      return t('skill.import.batch_recovery')
    case 'publish_failed':
      return t('skill.import.batch_failed')
  }
}

/**
 * Skill handlers delegating to the `skillService` direct-import singleton. Legacy routes keep
 * their `SkillResult` envelope until their callers migrate; new routes return data directly so
 * IpcApi owns error serialization.
 */
async function toSkillResult<T>(
  op: () => Promise<T>,
  failMessage: string,
  describeFailure?: (error: unknown) => LocalImportFailure | null
): Promise<SkillResult<T>> {
  try {
    return { success: true, data: await op() }
  } catch (error) {
    const failure = describeFailure?.(error)
    if (failure) {
      logger.error(failMessage, {
        error,
        failureCode: failure.code,
        targetPath: failure.targetPath
      })
    } else {
      logger.error(failMessage, error as Error)
    }
    return {
      success: false,
      error: failure ? failure.message : error instanceof Error ? error.message : String(error)
    }
  }
}

export const skillHandlers: IpcHandlersFor<typeof skillRequestSchemas> = {
  'skill.subscription.add': ({ url }) => application.get('SkillSubscriptionService').add(url),
  'skill.subscription.list': async ({ sourceId }) => application.get('SkillSubscriptionService').list(sourceId),
  'skill.subscription.refresh': ({ sourceId }) => application.get('SkillSubscriptionService').refresh(sourceId),
  'skill.subscription.remove': ({ sourceId }) => application.get('SkillSubscriptionService').remove(sourceId),
  'skill.subscription.detail': ({ sourceId, itemId }) =>
    application.get('SkillSubscriptionService').detail(sourceId, itemId),
  'skill.subscription.install': ({ sourceId, itemId }) =>
    application.get('SkillSubscriptionService').install(sourceId, itemId),
  'skill.export': ({ skillId }) => skillService.exportArchive(skillId),
  'skill.marketplace.list': (input) => listMarketplaceSkills(input),
  'skill.marketplace.detail': ({ id }) => application.get('PluginManagerService').getMarketplaceSkillDetail(id),
  'skill.marketplace.scan_repo': ({ repository, registry }) =>
    application.get('PluginManagerService').scanSkillRepository(repository, registry),
  'skill.marketplace.install_repo': ({ installSources }) =>
    application.get('PluginManagerService').installRepositorySkills(installSources),
  'skill.marketplace.install': ({ id, memberPaths }) =>
    application.get('PluginManagerService').installMarketplaceSkill(id, memberPaths),
  'skill.import.preview': async (options) => {
    const preview = await skillService.previewImport(options)
    return {
      ...preview,
      items: preview.items.map((item) => (item.code ? { ...item, message: describeBatchFailure(item.code) } : item))
    }
  },
  'skill.import.apply': async (options) => {
    const outcomes = await skillService.applyImport(options)
    return outcomes.map((item) => ('code' in item ? { ...item, message: describeBatchFailure(item.code) } : item))
  },
  'skill.install': ({ installSource }) =>
    toSkillResult(
      () => application.get('PluginManagerService').installRemoteSkill({ installSource }),
      'Failed to install skill'
    ),
  'skill.uninstall': ({ skillId }) =>
    toSkillResult(() => application.get('PluginManagerService').uninstallSkill(skillId), 'Failed to uninstall skill'),
  'skill.set_mirror_enabled': async ({ skillId, mirrorEnabled }) => {
    const updated = await skillService.setMirrorEnabled(skillId, mirrorEnabled)
    if (!updated) throw new Error(`Skill not found: ${skillId}`)
    return updated
  },
  'skill.install_from_zip': ({ zipFilePath }) =>
    toSkillResult(
      () => application.get('PluginManagerService').installSkillFromZip({ zipFilePath }),
      'Failed to install skill from ZIP',
      (error) => describeLocalImportFailure(error, 'zip')
    ),
  'skill.install_from_directory': ({ directoryPath }) =>
    toSkillResult(
      () => application.get('PluginManagerService').installSkillFromDirectory({ directoryPath }),
      'Failed to install skill from directory',
      (error) => describeLocalImportFailure(error, 'directory')
    ),
  'skill.list_for_agent': (query) => skillService.list(query),
  'skill.list_catalog': (query) => skillService.listCatalog(query),
  'skill.list_local': ({ workdir }) =>
    toSkillResult(() => skillService.listLocal(workdir), 'Failed to list local plugins'),
  'skill.reconcile': (input) => {
    if ('externalExportsOnly' in input) return skillService.syncExternalExports()
    return input.skillId ? skillService.reconcileSkill(input.skillId) : skillService.reconcileSkills()
  },
  'skill.remote.check': ({ skillId }) => application.get('PluginManagerService').checkLegacySkillRemoteUpdate(skillId),
  'skill.remote.apply': async (options) => {
    try {
      return await application.get('PluginManagerService').applyLegacySkillRemoteUpdate(options)
    } catch (error) {
      if (error instanceof SkillRemoteUpdateError) throw new IpcError(error.code, error.message)
      throw error
    }
  },
  'skill.discover_system': () => skillService.discoverSystem(),
  'skill.import_system': ({ directoryPath }) =>
    application.get('PluginManagerService').importSystemSkill({ directoryPath }),
  'skill.folder.open': async ({ skillId }, { senderId }) => {
    if (!senderId) throw new Error('Skill folders can only be opened from a managed window')

    const skill = await skillService.getById(skillId)
    if (!skill) throw new Error(`Skill not found: ${skillId}`)

    const errorMessage = await shell.openPath(skillService.getInstalledSkillDirectory(skill))
    if (errorMessage) throw new Error(`Failed to open skill folder: ${errorMessage}`)
  },
  'skill.folder.resolve': async ({ skillId }) => {
    const skill = await skillService.getById(skillId)
    if (!skill) throw new Error(`Skill not found: ${skillId}`)

    const rootPath = AbsoluteFilePathSchema.parse(skillService.getInstalledSkillDirectory(skill))
    if (skill.source === 'builtin') {
      return { rootPath, access: 'read_only', readOnlyReason: 'builtin' }
    }
    if (skill.sourcePluginId || skill.source === 'plugin') {
      return { rootPath, access: 'read_only', readOnlyReason: 'plugin' }
    }
    return { rootPath, access: 'read_write' }
  }
}
