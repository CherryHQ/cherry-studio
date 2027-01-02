import type * as NodeFs from 'node:fs'
import type * as NodeOs from 'node:os'
import type * as NodePath from 'node:path'
import path from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import type { KnowledgeItem } from '@shared/data/types/knowledge'
import type { PosixRelativeFilePath } from '@shared/utils/file'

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

const { chooseDirectoryPathPrefix, expandDirectoryOwnerToTree } = await import('../directory')
const realFs = await vi.importActual<typeof NodeFs>('node:fs')
const realOs = await vi.importActual<typeof NodeOs>('node:os')
const realPath = await vi.importActual<typeof NodePath>('node:path')

afterEach(() => {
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

function createDirectoryOwner(source: string, pinned?: string): KnowledgeItem {
  return {
    id: 'dir-owner-1',
    baseId: 'kb-1',
    groupId: null,
    type: 'directory',
    data: { source, ...(pinned ? { relativePath: pinned as PosixRelativeFilePath } : {}) },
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

  // Regression (PR #31408 f7, I1): the prefix is the material identity every synthesis
  // `sources` citation keys off. Re-selecting it from the folder basename on each expand
  // shifted suffixed names down (`docs_1` → `docs`) after a same-titled sibling's deletion,
  // silently redirecting citations. A container that already owns a prefix keeps it while
  // no other item occupies that name — even when the plain basename has freed up.
  it('keeps the container\u2019s already-pinned prefix when the basename slot has freed up', () => {
    const owner = createDirectoryOwner('/parents/second/docs', 'docs_1')
    // Reserved top-level names after the first `docs` container was deleted: only the
    // sibling's `docs_2` remains — `docs` is free, and the old basename-first rule took it.
    expect(chooseDirectoryPathPrefix(owner, new Set(['docs_2']))).toBe('docs_1')
  })

  it('re-picks a fresh prefix when another item occupies the pinned name', () => {
    const owner = createDirectoryOwner('/parents/second/docs', 'docs_1')
    // Corrupt/unexpected state: something else already owns `docs_1`. Fall back to the
    // ordinary basename-first dedupe instead of clashing.
    expect(chooseDirectoryPathPrefix(owner, new Set(['docs_1']))).toBe('docs')
  })

  it('ignores a stored multi-segment value for the reuse fast path (it cannot be a container prefix)', () => {
    const owner = createDirectoryOwner('/parents/second/docs', 'stale/docs_1')
    // Container prefixes are single top-level segments; a divergent stored value must not
    // be reused verbatim (shell cleanup deletes `raw/<relativePath>` recursively).
    expect(chooseDirectoryPathPrefix(owner, new Set())).toBe('docs')
  })

  // Regression (PR #31408 f8, I1): directories created by a folder SCAN own an
  // ANCESTOR-RELATIVE namespace (`project/docs`), not a top-level name. Reindexing one
  // such subfolder alone must keep that namespace — re-picking from the basename moved
  // the whole subtree to a fresh top-level prefix (`docs/a.md`), silently redirecting
  // approved synthesis citations after a restore re-scanned the parent back.
  it('reuses a nested container\u2019s namespace when it sits inside the current parent prefix', () => {
    const owner = createDirectoryOwner('/anywhere/docs', 'project/docs')
    // The parent container always shows up in the reserved set via its own pin — the old
    // two-arg path treated the nested pin as unusable and returned a fresh top-level name.
    expect(chooseDirectoryPathPrefix(owner, new Set(['project']), 'project')).toBe('project/docs')
  })

  it('reuses a deeper nested namespace when it is the parent prefix plus one segment', () => {
    const owner = createDirectoryOwner('/anywhere/docs', 'project/sub/docs')
    expect(chooseDirectoryPathPrefix(owner, new Set(['project']), 'project/sub')).toBe('project/sub/docs')
  })

  it('re-picks for a nested pin that no longer sits inside the parent shell (corrupt state)', () => {
    const owner = createDirectoryOwner('/anywhere/docs', 'stale/docs')
    // Parent was re-pinned elsewhere (`project`): keeping `stale/docs` would copy bytes
    // outside the shell cleanup is scoped to — fall back to the ordinary basename rule.
    expect(chooseDirectoryPathPrefix(owner, new Set(['project', 'stale']), 'project')).toBe('docs')
  })

  // Regression (PR #31408 f9, I1): rows written by the PRE-pinning build (frozen base
  // 3019fa86, directory.ts:144-148) carry only `source` — the f8 reuse rule skipped them
  // and re-picked a fresh top-level name, drifting the subtree and later redirecting
  // approved citations. When the caller offers a recovered ancestor-relative namespace
  // (nearest pinned ancestor + source-relative chain), an unpinned row takes it instead.
  it('takes the caller-recovered namespace for a legacy row without a pin', () => {
    expect(
      chooseDirectoryPathPrefix(
        createDirectoryOwner('/abs/project/docs'),
        new Set(['project']),
        'project',
        'project/docs'
      )
    ).toBe('project/docs')
  })

  it('keeps the own-pin reuse decision ahead of the recovered candidate', () => {
    // Defensive precedence: recovery only speaks for never-pinned rows; a corrupt candidate
    // must never override the reuse rules f7/f8 established.
    const owner = createDirectoryOwner('/abs/project/docs', 'project/docs')
    expect(chooseDirectoryPathPrefix(owner, new Set(['project']), 'project', 'project/other')).toBe('project/docs')
  })

  it('drops a recovered candidate that is not a contained relative path', () => {
    // Defense in depth: the caller guards nesting, but an escaping candidate must not reach
    // storage — PosixRelativeFilePathSchema tolerates `../x`, so the chooser checks segments.
    expect(
      chooseDirectoryPathPrefix(createDirectoryOwner('/abs/x/docs'), new Set(['docs']), undefined, '../escape')
    ).toBe('docs_1')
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
        data: { source: path.join(rootDir, 'agents'), relativePath: 'anna/agents' },
        children: [
          {
            type: 'directory',
            data: { source: nestedDir, relativePath: 'anna/agents/skills' },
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

  // Regression (PR #31408 f9, I2): the scan folded EVERY `\` in entry names to `/`, but on
  // POSIX `\` is an ordinary filename character — a sibling literally named `docs\extra.md`
  // got stored one segment deep inside the `docs` shell, where a single-subfolder reindex
  // (shell-level recursive remove) silently deleted its stored copy while its row stayed
  // `completed`. Only the host separator may be folded.
  // oxlint-disable-next-line native-platform/explicit-tags -- The fixture exercises the POSIX filename boundary (literal `\`), which Windows cannot host.
  it.skipIf(process.platform === 'win32')(
    'keeps literal backslashes of POSIX filenames inside the name instead of splitting segments',
    async () => {
      tempRoot = createTempRoot()
      const rootDir = path.join(tempRoot, 'project')
      realFs.mkdirSync(path.join(rootDir, 'docs'), { recursive: true })
      realFs.writeFileSync(path.join(rootDir, 'docs', 'a.md'), '# a')
      realFs.writeFileSync(path.join(rootDir, 'docs\\extra.md'), '# extra')

      const owner = createDirectoryOwner(rootDir)
      const children = await expandDirectoryOwnerToTree(owner, 'kb-1', 'project', createSignal(), ignoreCopyProgress)

      const filePaths: string[] = []
      const walk = (nodes: typeof children) => {
        for (const node of nodes) {
          if (node.type === 'file') filePaths.push(node.data.relativePath)
          else walk(node.children)
        }
      }
      walk(children)
      expect(filePaths).toContain('project/docs/a.md')
      expect(filePaths).toContain('project/docs\\extra.md')
      expect(filePaths).not.toContain('project/docs/extra.md')
    }
  )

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
