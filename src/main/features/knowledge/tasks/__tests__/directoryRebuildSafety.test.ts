import { describe, expect, it } from 'vitest'

import { ErrorCode } from '@shared/data/api/errors'

import { assertDirectoryRebuildSafe } from '../utils/directoryRebuildSafety'
import { createDirectoryItem, createFileItem, createNoteItem, createUrlItem } from './jobHandlerTestUtils'

describe('directory rebuild safety', () => {
  const root = createDirectoryItem('imported-docs')
  it.each([createNoteItem(), createUrlItem(), createFileItem()])('protects independent $type content', (item) => {
    expect(() => assertDirectoryRebuildSafe(root, [item])).toThrow('independently added documents')
  })
  it('allows only filesystem descendants, including nested directory rows', () => {
    const file = createFileItem()
    file.data.source = '/imported-docs/nested/a.pdf'
    const directory = createDirectoryItem('nested')
    directory.data.source = '/imported-docs/nested'
    expect(() => assertDirectoryRebuildSafe(root, [directory, file])).not.toThrow()
  })
  it('rejects a sibling sharing the folder name prefix', () => {
    const file = createFileItem()
    file.data.source = '/imported-docs-other/a.pdf'
    expect(() => assertDirectoryRebuildSafe(root, [file])).toThrow('independently added documents')
  })
  it.each(['.independent.md', '.private/independent.md', 'nested/.private/independent.md'])(
    'protects scanner-hidden %s',
    (relative) => {
      const file = createFileItem()
      file.data.source = `/imported-docs/${relative}`
      expect(() => assertDirectoryRebuildSafe(root, [file])).toThrow('independently added documents')
    }
  )
  it('protects a file under a nested mixed-case dependency directory', () => {
    const file = createFileItem()
    file.data.source = '/imported-docs/nested/Vendor/independent.md'
    expect(() => assertDirectoryRebuildSafe(root, [file])).toThrow(
      expect.objectContaining({
        code: ErrorCode.VALIDATION_ERROR,
        message: expect.stringContaining('independently added documents')
      })
    )
  })
  it('protects a dependency directory row', () => {
    const directory = createDirectoryItem('node_modules')
    directory.data.source = '/imported-docs/node_modules'
    expect(() => assertDirectoryRebuildSafe(root, [directory])).toThrow(
      expect.objectContaining({
        code: ErrorCode.VALIDATION_ERROR,
        message: expect.stringContaining('independently added documents')
      })
    )
  })
  it('protects descendants of a dependency root and allows an empty dependency root', () => {
    const dependencyRoot = createDirectoryItem('node_modules')
    const file = createFileItem()
    file.data.source = '/node_modules/a.md'
    expect(() => assertDirectoryRebuildSafe(dependencyRoot, [])).not.toThrow()
    expect(() => assertDirectoryRebuildSafe(dependencyRoot, [file])).toThrow(
      expect.objectContaining({
        code: ErrorCode.VALIDATION_ERROR,
        message: expect.stringContaining('independently added documents')
      })
    )
  })
  it('allows dependency-like names below the root and dependency directories above it', () => {
    const nestedRoot = createDirectoryItem('imported-docs')
    nestedRoot.data.source = '/vendor/imported-docs'
    const file = createFileItem()
    file.data.source = '/vendor/imported-docs/my_node_modules/node_modules.md'
    expect(() => assertDirectoryRebuildSafe(nestedRoot, [file])).not.toThrow()
  })
  it('leaves selected leaf roots alone', () => {
    expect(() => assertDirectoryRebuildSafe(createNoteItem(), [createUrlItem()])).not.toThrow()
  })
})
