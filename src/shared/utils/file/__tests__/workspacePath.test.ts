import { describe, expect, it } from 'vitest'

import { getUnsafeWorkspaceRootReason, isUnsafeWorkspaceRootPath } from '../workspacePath'

describe('workspacePath safety guard', () => {
  it.each(['/', '///', '/tmp/..', '/Users/..', 'C:\\', 'C:/', 'C:\\foo\\..', '\\\\server\\share'])(
    'flags filesystem root %s as filesystem_root',
    (candidate) => {
      expect(getUnsafeWorkspaceRootReason(candidate)).toBe('filesystem_root')
      expect(isUnsafeWorkspaceRootPath(candidate)).toBe(true)
    }
  )

  it.each([
    '/System',
    '/System/',
    '/Library',
    '/Applications',
    '/Volumes',
    '/private',
    '/usr',
    '/etc',
    '/var',
    '/dev',
    '/proc',
    '/sys',
    '/Users',
    'C:\\Windows',
    'C:/Program Files',
    'C:\\Program Files (x86)',
    'C:\\ProgramData',
    'C:\\Users'
  ])('flags top-level OS directory %s as system_directory', (candidate) => {
    expect(getUnsafeWorkspaceRootReason(candidate)).toBe('system_directory')
    expect(isUnsafeWorkspaceRootPath(candidate)).toBe(true)
  })

  it.each([
    '/tmp/project',
    '/var/folders/ab/cd/T/workspace',
    '/Users/alice/projects/cherry-studio',
    'C:\\Users\\alice\\projects\\cherry-studio',
    '\\\\server\\share\\project',
    'relative/path',
    ''
  ])('allows legitimate workspace or non-root path %s', (candidate) => {
    expect(getUnsafeWorkspaceRootReason(candidate)).toBeNull()
    expect(isUnsafeWorkspaceRootPath(candidate)).toBe(false)
  })
})
