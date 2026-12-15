import type * as NodeFs from 'node:fs'
import type * as NodeOs from 'node:os'
import type * as NodePath from 'node:path'
import path from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import type { KnowledgeItem } from '@shared/data/types/knowledge'
import type { AbsoluteFilePath } from '@shared/types/file'

import type * as PathStorage from '../../../pathStorage'

const copyFileIntoKnowledgeBaseAtMock = vi.hoisted(() =>
  vi.fn(async (_baseId: string, _externalPath: string, relativePath: string) => relativePath)
)

vi.mock('node:path', async () => {
  const actual = await vi.importActual<typeof NodePath>('node:path')
  const mocked = {
    ...actual,
    resolve: vi.fn((...paths: string[]) => actual.resolve(...paths)),
    basename: vi.fn((filePath: string, suffix?: string) => actual.basename(filePath, suffix)),
    parse: vi.fn((filePath: string) => actual.parse(filePath))
  }
  return { ...mocked, default: mocked }
})

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  return mockApplicationFactory()
})

vi.mock('../../../pathStorage', async () => {
  const actual = await vi.importActual<typeof PathStorage>('../../../pathStorage')
  return {
    ...actual,
    copyFileIntoKnowledgeBaseAt: copyFileIntoKnowledgeBaseAtMock
  }
})

const { getProcessedMarkdownRelativePath } = await import('../../../pathStorage')
const { chooseDirectoryPathPrefix, expandDirectoryOwnerToTree } = await import('../directory')
const realFs = await vi.importActual<typeof NodeFs>('node:fs')
const realOs = await vi.importActual<typeof NodeOs>('node:os')
const realPath = await vi.importActual<typeof NodePath>('node:path')

afterEach(() => {
  copyFileIntoKnowledgeBaseAtMock.mockReset().mockImplementation(async (_base, _source, relative) => relative)
  vi.mocked(path.resolve).mockImplementation(realPath.resolve)
  vi.mocked(path.basename).mockImplementation(realPath.basename)
  vi.mocked(path.parse).mockImplementation(realPath.parse)
})

function createTempRoot() {
  return realFs.mkdtempSync(path.join(realOs.tmpdir(), 'knowledge-directory-expand-'))
}

function createSignal() {
  return new AbortController().signal
}

function createDirectoryOwner(source: string): KnowledgeItem {
  return {
    id: 'dir-owner-1',
    baseId: 'kb-1',
    groupId: null,
    type: 'directory',
    data: { source },
    status: 'processing',
    error: null,
    createdAt: '2026-04-08T00:00:00.000Z',
    updatedAt: '2026-04-08T00:00:00.000Z'
  }
}

const ignoreCopyProgress = vi.fn()

describe('chooseDirectoryPathPrefix', () => {
  it('uses the directory basename when that top-level name is free', () => {
    expect(chooseDirectoryPathPrefix(createDirectoryOwner('/some/path/anna'), new Set())).toBe('anna')
  })

  it('dedupes with a `_N` suffix when the top-level name is already taken', () => {
    expect(chooseDirectoryPathPrefix(createDirectoryOwner('/some/path/project'), new Set(['project']))).toBe(
      'project_1'
    )
  })

  it('dedupes after the whole basename, not before a fake extension', () => {
    // A folder literally named `report.v2`: the trailing `.v2` is part of the name,
    // not a file extension, so the suffix must land after it (`report.v2_1`).
    expect(chooseDirectoryPathPrefix(createDirectoryOwner('/some/path/report.v2'), new Set(['report.v2']))).toBe(
      'report.v2_1'
    )
  })

  it('uses the drive name as the prefix for a Windows drive root', () => {
    vi.mocked(path.resolve).mockImplementation(realPath.win32.resolve)
    vi.mocked(path.basename).mockImplementation(realPath.win32.basename)
    vi.mocked(path.parse).mockImplementation(realPath.win32.parse)

    expect(chooseDirectoryPathPrefix(createDirectoryOwner('C:\\'), new Set())).toBe('C')
  })

  it('keeps a Windows-illegal character the local filesystem accepts', () => {
    // Native expansion reads a folder that exists here, so its name is legal here — no
    // `sanitizeFilename`. Migration cannot make that assumption (a v1 row may carry a path from
    // another OS) and does sanitize, so the same folder is `a_b` when migrated and `a<b` after a
    // container reindex. Pinned on both sides: `KnowledgeMappings.test.ts` holds the counterpart.
    vi.mocked(path.resolve).mockImplementation(realPath.posix.resolve)
    vi.mocked(path.basename).mockImplementation(realPath.posix.basename)
    vi.mocked(path.parse).mockImplementation(realPath.posix.parse)

    expect(chooseDirectoryPathPrefix(createDirectoryOwner('/some/path/a<b'), new Set())).toBe('a<b')
  })

  it('rejects the reserved .cherry prefix before it can be persisted', () => {
    expect(() => chooseDirectoryPathPrefix(createDirectoryOwner('/some/path/.cherry'), new Set())).toThrow(
      'Knowledge relative path is reserved: .cherry'
    )
  })

  it('rejects a non-directory owner', () => {
    const fileOwner = { ...createDirectoryOwner('/some/path/x'), type: 'file' } as KnowledgeItem
    expect(() => chooseDirectoryPathPrefix(fileOwner, new Set())).toThrow("must be type 'directory'")
  })
})

describe('expandDirectoryOwnerToTree', () => {
  let tempRoot: string | undefined

  afterEach(() => {
    if (tempRoot) {
      realFs.rmSync(tempRoot, { recursive: true, force: true })
      tempRoot = undefined
    }
  })

  it('allocates distinct source and artifact slots before scheduling sibling leaves', async () => {
    tempRoot = createTempRoot()
    const rootDir = path.join(tempRoot, 'images')
    realFs.mkdirSync(rootDir)
    for (const name of ['Photo.jpg', 'photo.png', 'photo.webp', 'photo.md', 'z.txt']) {
      realFs.writeFileSync(path.join(rootDir, name), 'stored bytes')
    }
    const result = await expandDirectoryOwnerToTree(
      createDirectoryOwner(rootDir),
      'kb-1',
      'images',
      createSignal(),
      ignoreCopyProgress
    )
    const leaves = result.filter((node) => node.type === 'file')
    expect(leaves).toHaveLength(5)
    const occupied = new Set<string>()
    for (const leaf of leaves) {
      if (leaf.type !== 'file') continue
      const paths = [leaf.data.relativePath]
      if (/\.(jpg|png|webp)$/i.test(leaf.data.relativePath))
        paths.push(getProcessedMarkdownRelativePath(leaf.data.relativePath))
      for (const name of paths) {
        expect(occupied.has(name.toLowerCase())).toBe(false)
        occupied.add(name.toLowerCase())
      }
    }
    expect(leaves.some((leaf) => leaf.data.source.endsWith('z.txt'))).toBe(true)
  })

  it.each([undefined, 'processor'])(
    'reserves directory paths before source and artifact allocation (%s)',
    async (processor) => {
      tempRoot = createTempRoot()
      const rootDir = path.join(tempRoot, 'reports')
      realFs.mkdirSync(rootDir)
      for (const name of ['report.pdf', 'report.md']) realFs.writeFileSync(path.join(rootDir, name), 'source')
      for (const name of ['report_1.pdf', 'report_1.md']) {
        realFs.mkdirSync(path.join(rootDir, name))
        realFs.writeFileSync(path.join(rootDir, name, 'child.txt'), 'child')
      }
      const result = await expandDirectoryOwnerToTree(
        createDirectoryOwner(rootDir),
        'kb-1',
        'reports',
        createSignal(),
        ignoreCopyProgress,
        processor
      )
      const leaves: string[] = []
      const collect = (nodes: typeof result) => {
        for (const node of nodes) {
          if (node.type === 'file') leaves.push(node.data.relativePath)
          else collect(node.children)
        }
      }
      collect(result)
      expect(leaves).toHaveLength(4)
      expect(leaves).toContain('reports/report_1.pdf/child.txt')
      expect(leaves).toContain('reports/report_1.md/child.txt')
      expect(leaves).not.toContain('reports/report_1.pdf')
      expect(leaves).not.toContain('reports/report_1.md')
      const pdf = leaves.find((name) => name.endsWith('.pdf'))!
      expect(leaves).not.toContain(getProcessedMarkdownRelativePath(pdf))
    }
  )

  it('keeps a PDF future output separate from image OCR when a processor is enabled later', async () => {
    tempRoot = createTempRoot()
    const rootDir = path.join(tempRoot, 'photos')
    realFs.mkdirSync(rootDir)
    realFs.writeFileSync(path.join(rootDir, 'photo.pdf'), 'pdf')
    realFs.writeFileSync(path.join(rootDir, 'photo.png'), 'image')
    const result = await expandDirectoryOwnerToTree(
      createDirectoryOwner(rootDir),
      'kb-1',
      'photos',
      createSignal(),
      ignoreCopyProgress,
      null
    )
    const files = result.filter((node) => node.type === 'file')
    const pdf = files.find((node) => node.data.source.endsWith('.pdf'))!
    const image = files.find((node) => node.data.source.endsWith('.png'))!
    const pdfOutput = getProcessedMarkdownRelativePath(pdf.data.relativePath)
    const imageOutput = getProcessedMarkdownRelativePath(image.data.relativePath)
    expect(pdfOutput).not.toBe(imageOutput)
    const { collectKnowledgeReservedRelativePaths } = await import('../../../pathStorage')
    const imageItem = { id: 'image', type: 'file', data: { ...image.data, indexedRelativePath: imageOutput } }
    const reserved = collectKnowledgeReservedRelativePaths([imageItem], {
      fileProcessorId: 'new-processor',
      excludeItemId: 'pdf'
    })
    expect(reserved.has(pdfOutput)).toBe(false)
  })

  it('copies long same-stem PDF and Markdown leaves through real atomic copies', async () => {
    tempRoot = createTempRoot()
    const rootDir = path.join(tempRoot, 'input')
    const output = path.join(tempRoot, 'output')
    realFs.mkdirSync(rootDir)
    realFs.mkdirSync(output)
    const stem = 'a'.repeat(210)
    for (const name of [stem + '.pdf', stem + '.md', 'normal.txt']) realFs.writeFileSync(path.join(rootDir, name), name)
    const { copy } = await import('@main/utils/file/fs')
    for (let index = 0; index < 3; index++) {
      copyFileIntoKnowledgeBaseAtMock.mockImplementationOnce(async (_base, source, relative) => {
        const target = path.join(output, path.basename(relative))
        await copy(source as AbsoluteFilePath, target as AbsoluteFilePath)
        return relative
      })
    }
    const result = await expandDirectoryOwnerToTree(
      createDirectoryOwner(rootDir),
      'kb-1',
      'input',
      createSignal(),
      ignoreCopyProgress,
      null
    )
    const leaves = result.filter((node) => node.type === 'file')
    expect(leaves).toHaveLength(3)
    for (const leaf of leaves)
      expect(realFs.readFileSync(path.join(output, path.basename(leaf.data.relativePath)), 'utf8')).toBe(
        path.basename(leaf.data.source)
      )
    expect(realFs.readdirSync(output)).toHaveLength(3)
  })

  it('imports all supported image formats from directories', async () => {
    tempRoot = createTempRoot()
    const rootDir = path.join(tempRoot, 'images')
    realFs.mkdirSync(rootDir)
    for (const ext of ['jpg', 'jpeg', 'png', 'bmp', 'gif', 'webp']) {
      realFs.writeFileSync(path.join(rootDir, `photo.${ext}`), 'fake image bytes')
    }
    const owner = createDirectoryOwner(rootDir)
    const result = await expandDirectoryOwnerToTree(owner, 'kb-1', 'images', createSignal(), ignoreCopyProgress)
    expect(JSON.stringify(result)).toContain('photo.png')
    for (const ext of ['jpg', 'jpeg', 'png', 'bmp', 'gif', 'webp']) {
      expect(JSON.stringify(result)).toContain(`photo.${ext}`)
    }
  })

  it('expands a directory owner into a tree while preserving hierarchy', async () => {
    tempRoot = createTempRoot()
    const rootDir = path.join(tempRoot, 'anna')
    const nestedDir = path.join(rootDir, 'agents', 'skills')
    realFs.mkdirSync(nestedDir, { recursive: true })
    realFs.writeFileSync(path.join(rootDir, '.dockerignore'), 'node_modules')
    realFs.writeFileSync(path.join(nestedDir, 'skill.md'), '# skill')

    const owner = createDirectoryOwner(rootDir)
    const pathPrefix = chooseDirectoryPathPrefix(owner, new Set())
    const children = await expandDirectoryOwnerToTree(owner, 'kb-1', pathPrefix, createSignal(), ignoreCopyProgress)

    expect(pathPrefix).toBe('anna')
    expect(children).toEqual([
      {
        type: 'directory',
        data: { source: path.join(rootDir, 'agents') },
        children: [
          {
            type: 'directory',
            data: { source: nestedDir },
            children: [
              {
                type: 'file',
                data: {
                  source: path.join(nestedDir, 'skill.md'),
                  relativePath: 'anna/agents/skills/skill.md'
                }
              }
            ]
          }
        ]
      }
    ])
  })

  it('skips empty nested directories while preserving non-empty directory hierarchy', async () => {
    tempRoot = createTempRoot()
    const rootDir = path.join(tempRoot, 'workspace')
    const emptyDir = path.join(rootDir, 'empty')
    const nestedDir = path.join(rootDir, 'guides', 'api')
    realFs.mkdirSync(emptyDir, { recursive: true })
    realFs.mkdirSync(nestedDir, { recursive: true })
    realFs.writeFileSync(path.join(rootDir, 'readme.md'), '# readme')
    realFs.writeFileSync(path.join(nestedDir, 'reference.md'), '# reference')

    const owner = createDirectoryOwner(rootDir)
    const children = await expandDirectoryOwnerToTree(
      owner,
      'kb-1',
      chooseDirectoryPathPrefix(owner, new Set()),
      createSignal(),
      ignoreCopyProgress
    )

    expect(JSON.stringify(children)).not.toContain(emptyDir)
    expect(children).toContainEqual(
      expect.objectContaining({
        type: 'file',
        data: expect.objectContaining({
          source: path.join(rootDir, 'readme.md'),
          relativePath: 'workspace/readme.md'
        })
      })
    )
    expect(children).toContainEqual(
      expect.objectContaining({
        type: 'directory',
        data: expect.objectContaining({ source: path.join(rootDir, 'guides') }),
        children: [
          expect.objectContaining({
            type: 'directory',
            data: expect.objectContaining({ source: nestedDir }),
            children: [
              expect.objectContaining({
                type: 'file',
                data: expect.objectContaining({
                  source: path.join(nestedDir, 'reference.md'),
                  relativePath: 'workspace/guides/api/reference.md'
                })
              })
            ]
          })
        ]
      })
    )
  })

  it('skips unsupported file extensions while expanding directory trees', async () => {
    tempRoot = createTempRoot()
    const rootDir = path.join(tempRoot, 'workspace')
    realFs.mkdirSync(rootDir, { recursive: true })
    realFs.writeFileSync(path.join(rootDir, 'readme.md'), '# readme')
    realFs.writeFileSync(path.join(rootDir, 'app.exe'), 'binary')
    realFs.writeFileSync(path.join(rootDir, 'archive.zip'), 'zip')

    copyFileIntoKnowledgeBaseAtMock.mockClear()
    const owner = createDirectoryOwner(rootDir)
    const children = await expandDirectoryOwnerToTree(
      owner,
      'kb-1',
      chooseDirectoryPathPrefix(owner, new Set()),
      createSignal(),
      ignoreCopyProgress
    )

    expect(children).toEqual([
      {
        type: 'file',
        data: {
          source: path.join(rootDir, 'readme.md'),
          relativePath: 'workspace/readme.md'
        }
      }
    ])
    expect(copyFileIntoKnowledgeBaseAtMock).toHaveBeenCalledTimes(1)
    // The expansion copy threads the abort signal (so a hung file can be interrupted)
    // and sets overwrite so a retry re-copies over its own orphans from a prior attempt.
    expect(copyFileIntoKnowledgeBaseAtMock).toHaveBeenCalledWith(
      'kb-1',
      path.join(rootDir, 'readme.md'),
      'workspace/readme.md',
      { signal: expect.any(AbortSignal), overwrite: true }
    )
  })

  it('skips common development dependency directories from copying and progress', async () => {
    tempRoot = createTempRoot()
    const rootDir = path.join(tempRoot, 'workspace')
    const dependencyDirectories = [
      'node_modules',
      'bower_components',
      'jspm_packages',
      'vendor',
      'Pods',
      'Carthage',
      'venv',
      '__pypackages__'
    ]
    realFs.mkdirSync(rootDir, { recursive: true })
    realFs.writeFileSync(path.join(rootDir, 'readme.md'), '# readme')
    for (const directory of dependencyDirectories) {
      const dependencyDir = path.join(rootDir, directory)
      realFs.mkdirSync(dependencyDir, { recursive: true })
      realFs.writeFileSync(path.join(dependencyDir, 'dependency.md'), '# dependency')
    }

    copyFileIntoKnowledgeBaseAtMock.mockClear()
    const onCopyProgress = vi.fn()
    const owner = createDirectoryOwner(rootDir)
    const children = await expandDirectoryOwnerToTree(
      owner,
      'kb-1',
      chooseDirectoryPathPrefix(owner, new Set()),
      createSignal(),
      onCopyProgress
    )

    expect(children).toEqual([
      {
        type: 'file',
        data: {
          source: path.join(rootDir, 'readme.md'),
          relativePath: 'workspace/readme.md'
        }
      }
    ])
    expect(copyFileIntoKnowledgeBaseAtMock).toHaveBeenCalledTimes(1)
    expect(onCopyProgress.mock.calls.map(([percent]) => percent)).toEqual([0, 100])
  })

  it('does not import a dependency directory selected as the root', async () => {
    tempRoot = createTempRoot()
    const rootDir = path.join(tempRoot, 'NODE_MODULES')
    realFs.mkdirSync(rootDir, { recursive: true })
    realFs.writeFileSync(path.join(rootDir, 'dependency.md'), '# dependency')

    copyFileIntoKnowledgeBaseAtMock.mockClear()
    const owner = createDirectoryOwner(rootDir)
    const children = await expandDirectoryOwnerToTree(
      owner,
      'kb-1',
      chooseDirectoryPathPrefix(owner, new Set()),
      createSignal(),
      ignoreCopyProgress
    )

    expect(children).toEqual([])
    expect(copyFileIntoKnowledgeBaseAtMock).not.toHaveBeenCalled()
  })

  it('reports copied files against the supported-file total', async () => {
    tempRoot = createTempRoot()
    const rootDir = path.join(tempRoot, 'workspace')
    const nestedDir = path.join(rootDir, 'guides')
    realFs.mkdirSync(nestedDir, { recursive: true })
    realFs.writeFileSync(path.join(rootDir, 'readme.md'), '# readme')
    realFs.writeFileSync(path.join(nestedDir, 'guide.txt'), 'guide')
    realFs.writeFileSync(path.join(rootDir, 'app.exe'), 'binary')
    const onCopyProgress = vi.fn()
    const owner = createDirectoryOwner(rootDir)
    const pathPrefix = chooseDirectoryPathPrefix(owner, new Set())

    await expandDirectoryOwnerToTree(owner, 'kb-1', pathPrefix, createSignal(), onCopyProgress)

    expect(onCopyProgress.mock.calls.map(([percent]) => percent)).toEqual([0, 50, 100])
  })

  it('gives same-basename files in different subdirectories distinct relative paths', async () => {
    tempRoot = createTempRoot()
    const rootDir = path.join(tempRoot, 'project')
    const dirA = path.join(rootDir, 'a')
    const dirB = path.join(rootDir, 'b')
    realFs.mkdirSync(dirA, { recursive: true })
    realFs.mkdirSync(dirB, { recursive: true })
    realFs.writeFileSync(path.join(dirA, 'notes.md'), '# a')
    realFs.writeFileSync(path.join(dirB, 'notes.md'), '# b')

    copyFileIntoKnowledgeBaseAtMock.mockClear()
    const owner = createDirectoryOwner(rootDir)
    const children = await expandDirectoryOwnerToTree(
      owner,
      'kb-1',
      chooseDirectoryPathPrefix(owner, new Set()),
      createSignal(),
      ignoreCopyProgress
    )

    const relativePaths = JSON.stringify(children)
    expect(relativePaths).toContain('project/a/notes.md')
    expect(relativePaths).toContain('project/b/notes.md')
    // No collision: copy is invoked once per file with a unique target path.
    const copiedTargets = copyFileIntoKnowledgeBaseAtMock.mock.calls.map((call) => call[2])
    expect(new Set(copiedTargets).size).toBe(copiedTargets.length)
  })

  it('stores children under a deduped prefix passed in by the caller', async () => {
    tempRoot = createTempRoot()
    const rootDir = path.join(tempRoot, 'project')
    realFs.mkdirSync(rootDir, { recursive: true })
    realFs.writeFileSync(path.join(rootDir, 'notes.md'), '# notes')

    const owner = createDirectoryOwner(rootDir)
    // A prior `project` directory already occupies that top-level name under raw/.
    const pathPrefix = chooseDirectoryPathPrefix(owner, new Set(['project']))
    const children = await expandDirectoryOwnerToTree(owner, 'kb-1', pathPrefix, createSignal(), ignoreCopyProgress)

    expect(pathPrefix).toBe('project_1')
    expect(children).toEqual([
      {
        type: 'file',
        data: {
          source: path.join(rootDir, 'notes.md'),
          relativePath: 'project_1/notes.md'
        }
      }
    ])
  })

  it('dedupes a dotted directory name after the whole basename, not before a fake extension', async () => {
    tempRoot = createTempRoot()
    // A folder literally named `report.v2`: the trailing `.v2` is part of the name,
    // not a file extension, so the suffix must land after it (`report.v2_1`).
    const rootDir = path.join(tempRoot, 'report.v2')
    realFs.mkdirSync(rootDir, { recursive: true })
    realFs.writeFileSync(path.join(rootDir, 'notes.md'), '# notes')

    const owner = createDirectoryOwner(rootDir)
    // A prior `report.v2` directory already occupies that top-level name under raw/.
    const pathPrefix = chooseDirectoryPathPrefix(owner, new Set(['report.v2']))
    const children = await expandDirectoryOwnerToTree(owner, 'kb-1', pathPrefix, createSignal(), ignoreCopyProgress)

    expect(pathPrefix).toBe('report.v2_1')
    expect(children).toEqual([
      {
        type: 'file',
        data: {
          source: path.join(rootDir, 'notes.md'),
          relativePath: 'report.v2_1/notes.md'
        }
      }
    ])
  })

  it('stops before reading when the runtime signal is already aborted', async () => {
    tempRoot = createTempRoot()
    const controller = new AbortController()
    const abortError = new Error('interrupted')
    controller.abort(abortError)

    await expect(
      expandDirectoryOwnerToTree(createDirectoryOwner(tempRoot), 'kb-1', 'root', controller.signal, ignoreCopyProgress)
    ).rejects.toBe(abortError)
  })
})

describe('explicit hidden additions cannot be reconstructed', () => {
  it('does not expand an explicit hidden file or a file under a hidden directory', async () => {
    const root = createTempRoot()
    try {
      realFs.writeFileSync(realPath.join(root, '.independent.md'), 'authoritative hidden file')
      realFs.mkdirSync(realPath.join(root, '.private'))
      realFs.writeFileSync(realPath.join(root, '.private', 'independent.md'), 'authoritative nested file')
      realFs.writeFileSync(realPath.join(root, 'visible.md'), 'visible file')
      const tree = await expandDirectoryOwnerToTree(
        createDirectoryOwner(root),
        'kb-1',
        'docs',
        createSignal(),
        ignoreCopyProgress
      )
      expect(tree).toHaveLength(1)
      expect(tree[0]).toMatchObject({ type: 'file', data: { source: realPath.join(root, 'visible.md') } })
      expect(realFs.readFileSync(realPath.join(root, '.independent.md'), 'utf8')).toBe('authoritative hidden file')
    } finally {
      realFs.rmSync(root, { recursive: true, force: true })
    }
  })
})
