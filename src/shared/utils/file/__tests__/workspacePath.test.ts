import { describe, expect, it } from 'vitest'

import { getBroadWorkspaceRootReason, isBroadWorkspaceRootPath, isFilesystemRootPath } from '../workspacePath'

describe('workspacePath broad-root classification', () => {
  it.each([
    '/',
    '///',
    '/tmp/..',
    '/Users/..',
    'C:\\',
    'C:/',
    'C:\\foo\\..',
    '\\\\server\\share',
    '//server/share',
    '//server/share/',
    '//server/share/project/..'
  ])('identifies filesystem root %s', (candidate) => {
    expect(isFilesystemRootPath(candidate)).toBe(true)
    expect(getBroadWorkspaceRootReason(candidate)).toBe('filesystem_root')
    expect(isBroadWorkspaceRootPath(candidate)).toBe(true)
  })

  it.each([
    ['/Users/alice', '/Users/alice'],
    ['/Users/alice/', '/Users/alice'],
    ['/Users/alice/docs/..', '/Users/alice'],
    ['C:\\Users\\Alice', 'C:\\Users\\alice\\'],
    ['C:/Users/Alice', 'C:\\Users\\alice']
  ])('identifies home directory %s (home=%s) as home_directory', (candidate, homeDir) => {
    expect(isFilesystemRootPath(candidate)).toBe(false)
    expect(getBroadWorkspaceRootReason(candidate, homeDir)).toBe('home_directory')
    expect(isBroadWorkspaceRootPath(candidate, homeDir)).toBe(true)
  })

  it.each([
    '/tmp/project',
    '/var/folders/ab/cd/T/workspace',
    '/Users/alice/projects/cherry-studio',
    '/etc',
    'C:\\Users\\alice\\projects\\cherry-studio',
    '\\\\server\\share\\project',
    '//server/share/project',
    'relative/path',
    ''
  ])('treats specific directory %s as non-broad', (candidate) => {
    expect(isFilesystemRootPath(candidate)).toBe(false)
    expect(getBroadWorkspaceRootReason(candidate, '/Users/alice')).toBeNull()
    expect(isBroadWorkspaceRootPath(candidate, '/Users/alice')).toBe(false)
  })
})
