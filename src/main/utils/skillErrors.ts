import type { skillErrorCodes } from '@shared/ipc/errors/skill'

export type SkillImportFailureCode = 'SKILL_DIRECTORY_NOT_FOUND' | 'INVALID_ZIP_FILE' | 'DIRECTORY_NOT_FOUND'

export class SkillImportError extends Error {
  constructor(
    readonly code: SkillImportFailureCode,
    message: string,
    options?: ErrorOptions
  ) {
    super(message, options)
    this.name = 'SkillImportError'
  }
}

export type SkillRemoteUpdateErrorCode = (typeof skillErrorCodes)[keyof typeof skillErrorCodes]

export class SkillRemoteUpdateError extends Error {
  constructor(
    readonly code: SkillRemoteUpdateErrorCode,
    message: string
  ) {
    super(message)
    this.name = 'SkillRemoteUpdateError'
  }
}
