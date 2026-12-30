import { describe, expect, it } from 'vitest'

import { type KnowledgeItem, KnowledgeItemSchema } from '@shared/data/types/knowledge'
import type { PosixRelativeFilePath } from '@shared/utils/file'

import { assertDirectoryRebuildSafe } from '../utils/directoryRebuildSafety'
import { createDirectoryItem, createFileItem, createNoteItem, createUrlItem } from './jobHandlerTestUtils'

describe('directory rebuild safety', () => {
  const root = createDirectoryItem('imported-docs')
  it.each([createNoteItem(), createUrlItem(), createFileItem()])('protects independent $type content', (item) => {
    expect(() => assertDirectoryRebuildSafe(root, [item])).toThrow('independently added documents')
  })
  it('allows nested scan results and legacy item ID placeholders', () => {
    const file = createFileItem()
    file.data.source = '/imported-docs/nested/a.pdf'
    file.data.relativePath = 'imported-docs/nested/a.pdf' as PosixRelativeFilePath
    const directory = createDirectoryItem('nested')
    directory.data.source = '/imported-docs/nested'
    directory.groupId = root.id
    file.groupId = directory.id
    expect(() => assertDirectoryRebuildSafe(root, [directory, file])).not.toThrow()
    expect(() => assertDirectoryRebuildSafe(root, [file, directory])).not.toThrow()
    file.data.relativePath = file.id as PosixRelativeFilePath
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
  it('preserves trailing spaces in directory and file sources across schema parsing', () => {
    const baseId = '00000000-0000-4000-8000-000000000001'
    const baseRoot = KnowledgeItemSchema.parse({
      ...root,
      id: '0198f3f2-7d1a-7abc-8def-123456789aa0',
      baseId,
      data: { source: '/docs' }
    })
    const nestedSpaced = KnowledgeItemSchema.parse({
      ...createDirectoryItem('0198f3f2-7d1a-7abc-8def-123456789aa1'),
      baseId,
      groupId: baseRoot.id,
      data: { source: '/docs/Nested ' }
    })
    const fileInSpaced = KnowledgeItemSchema.parse({
      ...createFileItem('0198f3f2-7d1a-7abc-8def-123456789aa2'),
      baseId,
      groupId: nestedSpaced.id,
      data: { source: '/docs/Nested /a.md', relativePath: 'Nested /a.md' }
    })
    expect(() => assertDirectoryRebuildSafe(baseRoot, [nestedSpaced, fileInSpaced])).not.toThrow()

    const nestedUntrimmed = KnowledgeItemSchema.parse({
      ...createDirectoryItem('0198f3f2-7d1a-7abc-8def-123456789aa3'),
      baseId,
      groupId: baseRoot.id,
      data: { source: '/docs/Nested' }
    })
    const fileMismatched = KnowledgeItemSchema.parse({
      ...createFileItem('0198f3f2-7d1a-7abc-8def-123456789aa4'),
      baseId,
      groupId: nestedUntrimmed.id,
      data: { source: '/docs/Nested /a.md', relativePath: 'Nested /a.md' }
    })
    expect(() => assertDirectoryRebuildSafe(baseRoot, [nestedUntrimmed, fileMismatched])).toThrow(
      'independently added documents'
    )
  })
  it('leaves selected leaf roots alone', () => {
    expect(() => assertDirectoryRebuildSafe(createNoteItem(), [createUrlItem()])).not.toThrow()
  })
})
