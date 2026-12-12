import { describe, expect, it } from 'vitest'

import type { KnowledgeItem } from '@shared/data/types/knowledge'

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
    directory.groupId = root.id
    file.groupId = directory.id
    expect(() => assertDirectoryRebuildSafe(root, [directory, file])).not.toThrow()
    expect(() => assertDirectoryRebuildSafe(root, [file, directory])).not.toThrow()
  })
  it('rejects a sibling sharing the folder name prefix', () => {
    const file = createFileItem()
    file.data.source = '/imported-docs-other/a.pdf'
    expect(() => assertDirectoryRebuildSafe(root, [file])).toThrow('independently added documents')
  })
  it.each(['.independent.md', '.private/independent.md', 'nested/.private/independent.md'])(
    'protects scanner-hidden %s',
    (relative) => {
      const descendants: KnowledgeItem[] = []
      let parentId = root.id
      let currentSource = '/imported-docs'
      const segments = relative.split('/')
      for (const dirName of segments.slice(0, -1)) {
        currentSource = `${currentSource}/${dirName}`
        const dir = createDirectoryItem(dirName)
        dir.groupId = parentId
        dir.data.source = currentSource
        descendants.push(dir)
        parentId = dir.id
      }
      const file = createFileItem()
      file.groupId = parentId
      file.data.source = `/imported-docs/${relative}`
      descendants.push(file)
      expect(() => assertDirectoryRebuildSafe(root, descendants)).toThrow('independently added documents')
    }
  )
  it('protects a nested file explicitly placed in the root folder', () => {
    const nested = createDirectoryItem('nested')
    nested.groupId = root.id
    nested.data.source = '/imported-docs/nested'
    const file = createFileItem()
    file.groupId = root.id
    file.data.source = '/imported-docs/nested/a.pdf'
    expect(() => assertDirectoryRebuildSafe(root, [nested, file])).toThrow('independently added documents')
    expect(() => assertDirectoryRebuildSafe(root, [file])).toThrow('independently added documents')
  })
  it('protects a file explicitly placed in a non-matching subfolder', () => {
    const directory = createDirectoryItem('nested')
    directory.groupId = root.id
    directory.data.source = '/imported-docs/nested'
    const topLevelInNested = createFileItem('file-top')
    topLevelInNested.groupId = directory.id
    topLevelInNested.data.source = '/imported-docs/a.pdf'
    expect(() => assertDirectoryRebuildSafe(root, [directory, topLevelInNested])).toThrow(
      'independently added documents'
    )

    const siblingInNested = createFileItem('file-sibling')
    siblingInNested.groupId = directory.id
    siblingInNested.data.source = '/imported-docs/other/a.pdf'
    expect(() => assertDirectoryRebuildSafe(root, [directory, siblingInNested])).toThrow(
      'independently added documents'
    )
  })
  it('protects a deeply nested directory placed under the root folder and unrecognized parent links', () => {
    const deep = createDirectoryItem('deep')
    deep.groupId = root.id
    deep.data.source = '/imported-docs/nested/deep'
    expect(() => assertDirectoryRebuildSafe(root, [deep])).toThrow('independently added documents')

    const nullParent = createFileItem('file-null')
    nullParent.data.source = '/imported-docs/a.pdf'
    expect(() => assertDirectoryRebuildSafe(root, [nullParent])).toThrow('independently added documents')

    const unknownParent = createFileItem('file-unknown')
    unknownParent.groupId = 'other-folder'
    unknownParent.data.source = '/imported-docs/a.pdf'
    expect(() => assertDirectoryRebuildSafe(root, [unknownParent])).toThrow('independently added documents')
  })
  it('leaves selected leaf roots alone', () => {
    expect(() => assertDirectoryRebuildSafe(createNoteItem(), [createUrlItem()])).not.toThrow()
  })
})
