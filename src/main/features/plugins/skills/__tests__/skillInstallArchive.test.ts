import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import JSZip from 'jszip'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as MarkdownParserModule from '@main/utils/markdownParser'
import { findAllSkillDirectories, findSkillMdPath, parseSkillMetadata } from '@main/utils/markdownParser'

vi.mock('@main/utils/markdownParser', async (importOriginal) => ({
  ...(await importOriginal<typeof MarkdownParserModule>()),
  parseSkillMetadata: vi.fn(),
  findAllSkillDirectories: vi.fn().mockResolvedValue([]),
  findSkillMdPath: vi.fn()
}))

import * as skillInstallArchive from '../skillInstallArchive'

describe('skillInstallArchive', () => {
  const tempDirs: string[] = []

  async function createTempDir(prefix: string): Promise<string> {
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
  }

  beforeEach(() => {
    vi.mocked(findSkillMdPath).mockReset()
    vi.mocked(findAllSkillDirectories).mockReset().mockResolvedValue([])
    vi.mocked(parseSkillMetadata).mockReset()
  })

  afterEach(async () => {
    await Promise.all(tempDirs.splice(0).map((dir) => fs.promises.rm(dir, { recursive: true, force: true })))
  })

  describe('limits and resolution', () => {
    it('rejects archives with more entries than extraction allows, reporting the archive total', async () => {
      const root = await createTempDir('skill-zip-limit-')
      const zipPath = path.join(root, 'over-limit.zip')
      const extractDir = path.join(root, 'extract')
      const zip = new JSZip()
      for (let index = 0; index < 60_000; index++) zip.file(`${index}.txt`, Buffer.alloc(0))
      await fs.promises.writeFile(zipPath, await zip.generateAsync({ type: 'nodebuffer' }))

      // 60000, not the 50001 a scan that stopped at the entry crossing the ceiling would report.
      await expect(skillInstallArchive.extractZip(zipPath, extractDir)).rejects.toThrow(
        'Skill archive contains 60000 entries, over the 50000-entry limit'
      )
    })

    it('refuses a skill directory over the per-skill size limit, reporting its real size', async () => {
      const skillDir = await createTempDir('skill-oversized-')
      // 110 MiB across 110 files: a scan that stopped at the file crossing the ceiling would report
      // 105906176 (the 101st file), not what the directory actually holds.
      for (let index = 0; index < 110; index++) {
        await fs.promises.writeFile(path.join(skillDir, `${index}.bin`), Buffer.alloc(1024 * 1024))
      }

      await expect(skillInstallArchive.assertSkillDirectoryWithinLimits(skillDir)).rejects.toThrow(
        'Skill holds 115343360 bytes, over the 104857600-byte limit'
      )
    })

    it('accepts a skill directory with more than the previous 2,000-file ceiling', async () => {
      const skillDir = await createTempDir('skill-many-files-')
      await fs.promises.writeFile(path.join(skillDir, 'SKILL.md'), '---\nname: many\n---\n')
      for (let index = 0; index < 2_500; index++) {
        await fs.promises.writeFile(path.join(skillDir, `${index}.txt`), '')
      }

      await expect(skillInstallArchive.assertSkillDirectoryWithinLimits(skillDir)).resolves.toBeUndefined()
    })

    it.each([
      ['outside the clone', async () => createTempDir('skill-external-')],
      [
        'at another directory in the same clone',
        async (repoDir: string) => {
          const other = path.join(repoDir, 'other-skill')
          await fs.promises.mkdir(other, { recursive: true })
          return other
        }
      ]
    ])('rejects a selected skill directory that is a symlink pointing %s', async (_case, createTarget) => {
      // Containment alone cannot catch the in-repo case: the target stays inside the clone, so the
      // user would silently install a different skill than the URL named.
      const repoDir = await createTempDir('skill-repo-')
      const targetDir = await createTarget(repoDir)
      await fs.promises.writeFile(path.join(targetDir, 'SKILL.md'), '# target')
      await fs.promises.symlink(
        targetDir,
        path.join(repoDir, 'linked'),
        process.platform === 'win32' ? 'junction' : 'dir'
      )
      vi.mocked(findSkillMdPath).mockResolvedValue(path.join(targetDir, 'SKILL.md'))

      await expect(skillInstallArchive.resolveSkillDirectory(repoDir, null, 'linked')).rejects.toThrow(
        'passes through a symlink'
      )
    })

    it('accepts an in-repository directory whose name starts with two dots', async () => {
      const repoDir = await createTempDir('skill-repo-')
      const skillDir = path.join(repoDir, '..archive')
      await fs.promises.mkdir(skillDir, { recursive: true })
      await fs.promises.writeFile(path.join(skillDir, 'SKILL.md'), '# archive')
      vi.mocked(findSkillMdPath).mockResolvedValue(path.join(skillDir, 'SKILL.md'))

      await expect(skillInstallArchive.resolveSkillDirectory(repoDir, null, '..archive')).resolves.toBe(
        await fs.promises.realpath(skillDir)
      )
    })

    it('fails closed when an explicit skills.sh target is not present', async () => {
      const repoDir = await createTempDir('skill-repo-')
      const otherSkill = path.join(repoDir, 'other-skill')
      await fs.promises.mkdir(otherSkill, { recursive: true })
      await fs.promises.writeFile(path.join(otherSkill, 'SKILL.md'), '# other')
      vi.mocked(findAllSkillDirectories).mockResolvedValue([{ folderPath: otherSkill, sourcePath: 'other-skill' }])
      vi.mocked(parseSkillMetadata).mockResolvedValue({ name: 'other-skill' } as never)

      await expect(skillInstallArchive.resolveSkillDirectory(repoDir, 'requested-skill', null)).rejects.toThrow(
        'No SKILL.md found for the specified skill: requested-skill'
      )
    })

    it('prefers a visible skills.sh match over a hidden match by frontmatter name', async () => {
      const parser = await vi.importActual<typeof MarkdownParserModule>('@main/utils/markdownParser')
      vi.mocked(findAllSkillDirectories).mockImplementation(parser.findAllSkillDirectories)
      vi.mocked(findSkillMdPath).mockImplementation(parser.findSkillMdPath)
      vi.mocked(parseSkillMetadata).mockImplementation(parser.parseSkillMetadata)

      const repoDir = await createTempDir('skill-repo-')
      const skillDir = path.join(repoDir, '.agent-skills', 'folder-name')
      const descriptor = '---\nname: reviewed-skill\ndescription: Example skill\n---\n# Example\n'
      await fs.promises.mkdir(skillDir, { recursive: true })
      await fs.promises.writeFile(path.join(skillDir, 'SKILL.md'), descriptor)
      const resolve = () =>
        skillInstallArchive.resolveSkillDirectory(repoDir, 'reviewed-skill', null, new Set(['.agent-skills']))
      await expect(resolve()).resolves.toBe(await fs.promises.realpath(skillDir))

      const duplicate = path.join(repoDir, 'skills', 'second')
      await fs.promises.mkdir(duplicate, { recursive: true })
      await fs.promises.writeFile(path.join(duplicate, 'SKILL.md'), descriptor)
      await expect(resolve()).resolves.toBe(await fs.promises.realpath(duplicate))
    })

    it('selects the unique skills.sh candidate whose metadata name matches the reviewed skill id', async () => {
      const repoDir = await createTempDir('skill-repo-')
      const first = path.join(repoDir, 'first', 'shared-name')
      const second = path.join(repoDir, 'second', 'shared-name')
      await Promise.all([fs.promises.mkdir(first, { recursive: true }), fs.promises.mkdir(second, { recursive: true })])
      await Promise.all([
        fs.promises.writeFile(path.join(first, 'SKILL.md'), '# first'),
        fs.promises.writeFile(path.join(second, 'SKILL.md'), '# second')
      ])
      vi.mocked(findAllSkillDirectories).mockResolvedValue([
        { folderPath: first, sourcePath: 'first/shared-name' },
        { folderPath: second, sourcePath: 'second/shared-name' }
      ])
      vi.mocked(parseSkillMetadata).mockImplementation(async (skillPath) => {
        return { name: skillPath === second ? 'reviewed-skill' : 'another-skill' } as never
      })
      vi.mocked(findSkillMdPath).mockImplementation(async (directory) => path.join(directory, 'SKILL.md'))

      await expect(skillInstallArchive.resolveSkillDirectory(repoDir, 'reviewed-skill', null)).resolves.toBe(
        await fs.promises.realpath(second)
      )
    })

    it('rejects skills.sh candidates only when multiple descriptors claim the reviewed skill id', async () => {
      const repoDir = await createTempDir('skill-repo-')
      const first = path.join(repoDir, 'first', 'shared-name')
      const second = path.join(repoDir, 'second', 'shared-name')
      vi.mocked(findAllSkillDirectories).mockResolvedValue([
        { folderPath: first, sourcePath: 'first/shared-name' },
        { folderPath: second, sourcePath: 'second/shared-name' }
      ])
      vi.mocked(parseSkillMetadata).mockResolvedValue({ name: 'reviewed-skill' } as never)

      await expect(skillInstallArchive.resolveSkillDirectory(repoDir, 'reviewed-skill', null)).rejects.toThrow(
        'Multiple SKILL.md files declare the specified skill: reviewed-skill'
      )
    })

    it('resolves a skills.sh slug when frontmatter uses a display name or mixed case', async () => {
      const parser = await vi.importActual<typeof MarkdownParserModule>('@main/utils/markdownParser')
      vi.mocked(findAllSkillDirectories).mockImplementation(parser.findAllSkillDirectories)
      vi.mocked(findSkillMdPath).mockImplementation(parser.findSkillMdPath)
      vi.mocked(parseSkillMetadata).mockImplementation(parser.parseSkillMetadata)

      const repoDir = await createTempDir('skill-repo-')
      const seedanceDir = path.join(repoDir, 'backend', 'app', 'data', 'agent_skills', 'cinedance-seedance')
      const pastelDir = path.join(repoDir, 'academic-figure-prompt-pastel')
      const mixedCaseDir = path.join(repoDir, 'de-AI-writing')
      const nonAsciiDir = path.join(repoDir, 'skills', 'video-director')

      await Promise.all(
        [seedanceDir, pastelDir, mixedCaseDir, nonAsciiDir].map((dir) => fs.promises.mkdir(dir, { recursive: true }))
      )
      await Promise.all([
        fs.promises.writeFile(path.join(seedanceDir, 'SKILL.md'), '---\nname: CINEDANCE Seedance 镜头导演\n---\n'),
        fs.promises.writeFile(
          path.join(pastelDir, 'SKILL.md'),
          '---\nname: Academic Figure Prompt — Modern ML Airy Style\n---\n'
        ),
        fs.promises.writeFile(path.join(mixedCaseDir, 'SKILL.md'), '---\nname: de-AI-writing\n---\n'),
        fs.promises.writeFile(path.join(nonAsciiDir, 'SKILL.md'), '---\nname: 镜头导演\n---\n')
      ])

      await expect(skillInstallArchive.resolveSkillDirectory(repoDir, 'cinedance-seedance', null)).resolves.toBe(
        await fs.promises.realpath(seedanceDir)
      )
      await expect(
        skillInstallArchive.resolveSkillDirectory(repoDir, 'academic-figure-prompt-modern-ml-airy-style', null)
      ).resolves.toBe(await fs.promises.realpath(pastelDir))
      await expect(skillInstallArchive.resolveSkillDirectory(repoDir, 'de-ai-writing', null)).resolves.toBe(
        await fs.promises.realpath(mixedCaseDir)
      )
      await expect(skillInstallArchive.resolveSkillDirectory(repoDir, 'video-director', null)).resolves.toBe(
        await fs.promises.realpath(nonAsciiDir)
      )
    })

    it('prefers exact frontmatter matches and fails closed on ambiguous display-name slugs or unrelated folders', async () => {
      const parser = await vi.importActual<typeof MarkdownParserModule>('@main/utils/markdownParser')
      vi.mocked(findAllSkillDirectories).mockImplementation(parser.findAllSkillDirectories)
      vi.mocked(findSkillMdPath).mockImplementation(parser.findSkillMdPath)
      vi.mocked(parseSkillMetadata).mockImplementation(parser.parseSkillMetadata)

      const repoDir = await createTempDir('skill-repo-')
      const displayDir = path.join(repoDir, 'skills', 'cinedance-seedance')
      const exactDir = path.join(repoDir, 'skills', 'exact-match')
      const declaredDir = path.join(repoDir, 'skills', 'unrelated-folder')
      await Promise.all([displayDir, exactDir, declaredDir].map((dir) => fs.promises.mkdir(dir, { recursive: true })))
      await Promise.all([
        fs.promises.writeFile(path.join(displayDir, 'SKILL.md'), '---\nname: CINEDANCE Seedance 镜头导演\n---\n'),
        fs.promises.writeFile(path.join(exactDir, 'SKILL.md'), '---\nname: cinedance-seedance\n---\n'),
        fs.promises.writeFile(path.join(declaredDir, 'SKILL.md'), '---\nname: declared-skill\n---\n')
      ])

      await expect(skillInstallArchive.resolveSkillDirectory(repoDir, 'cinedance-seedance', null)).resolves.toBe(
        await fs.promises.realpath(exactDir)
      )
      await expect(skillInstallArchive.resolveSkillDirectory(repoDir, 'unrelated-folder', null)).rejects.toThrow(
        'No SKILL.md found for the specified skill: unrelated-folder'
      )

      const ambiguousRepo = await createTempDir('skill-repo-ambiguous-')
      const first = path.join(ambiguousRepo, 'one', 'cinedance-seedance')
      const second = path.join(ambiguousRepo, 'two', 'director')
      await Promise.all([fs.promises.mkdir(first, { recursive: true }), fs.promises.mkdir(second, { recursive: true })])
      await Promise.all([
        fs.promises.writeFile(path.join(first, 'SKILL.md'), '---\nname: CINEDANCE Seedance 镜头导演\n---\n'),
        fs.promises.writeFile(path.join(second, 'SKILL.md'), '---\nname: CINEDANCE Seedance 导演\n---\n')
      ])

      await expect(
        skillInstallArchive.resolveSkillDirectory(ambiguousRepo, 'cinedance-seedance', null)
      ).rejects.toThrow('Multiple SKILL.md files declare the specified skill: cinedance-seedance')

      const rootOnlyRepo = await createTempDir('skill-repo-root-')
      await fs.promises.writeFile(path.join(rootOnlyRepo, 'SKILL.md'), '---\nname: 镜头导演\n---\n')
      await expect(
        skillInstallArchive.resolveSkillDirectory(rootOnlyRepo, path.basename(rootOnlyRepo), null)
      ).rejects.toThrow(`No SKILL.md found for the specified skill: ${path.basename(rootOnlyRepo)}`)

      const duplicateNonAsciiRepo = await createTempDir('skill-repo-dup-nonascii-')
      const nonAsciiOne = path.join(duplicateNonAsciiRepo, 'one')
      const nonAsciiTwo = path.join(duplicateNonAsciiRepo, 'two')
      await Promise.all([
        fs.promises.mkdir(nonAsciiOne, { recursive: true }),
        fs.promises.mkdir(nonAsciiTwo, { recursive: true })
      ])
      await Promise.all([
        fs.promises.writeFile(path.join(nonAsciiOne, 'SKILL.md'), '---\nname: 镜头导演\n---\n'),
        fs.promises.writeFile(path.join(nonAsciiTwo, 'SKILL.md'), '---\nname: 镜头导演\n---\n')
      ])
      await expect(skillInstallArchive.resolveSkillDirectory(duplicateNonAsciiRepo, 'one', null)).rejects.toThrow(
        'No SKILL.md found for the specified skill: one'
      )
      await expect(skillInstallArchive.resolveSkillDirectory(duplicateNonAsciiRepo, 'two', null)).rejects.toThrow(
        'No SKILL.md found for the specified skill: two'
      )
      const dupDescriptors = await skillInstallArchive.listNamedSkillDirectories(duplicateNonAsciiRepo)
      expect([
        ...skillInstallArchive
          .selectSkillsShMembers(
            duplicateNonAsciiRepo,
            dupDescriptors,
            skillInstallArchive.indexSkillsByName(duplicateNonAsciiRepo, dupDescriptors)
          )
          .keys()
      ]).toEqual([])
    })

    it('reports unambiguous mixed-case aliases only when one descriptor owns both handles', async () => {
      const parser = await vi.importActual<typeof MarkdownParserModule>('@main/utils/markdownParser')
      vi.mocked(findAllSkillDirectories).mockImplementation(parser.findAllSkillDirectories)
      vi.mocked(findSkillMdPath).mockImplementation(parser.findSkillMdPath)
      vi.mocked(parseSkillMetadata).mockImplementation(parser.parseSkillMetadata)

      const singleRepo = await createTempDir('skill-repo-mixed-single-')
      const mixedDir = path.join(singleRepo, 'de-AI-writing')
      await fs.promises.mkdir(mixedDir, { recursive: true })
      await fs.promises.writeFile(path.join(mixedDir, 'SKILL.md'), '---\nname: de-AI-writing\n---\n')

      await expect(skillInstallArchive.resolveSkillsShDescriptor(singleRepo, 'de-ai-writing')).resolves.toEqual({
        matchedDir: await fs.promises.realpath(mixedDir),
        aliasMembers: ['de-AI-writing']
      })
      await expect(skillInstallArchive.resolveSkillsShDescriptor(singleRepo, 'de-AI-writing')).resolves.toEqual({
        matchedDir: await fs.promises.realpath(mixedDir),
        aliasMembers: ['de-ai-writing']
      })

      const distinctRepo = await createTempDir('skill-repo-mixed-distinct-')
      const upperDir = path.join(distinctRepo, 'upper')
      const lowerDir = path.join(distinctRepo, 'lower')
      await Promise.all([
        fs.promises.mkdir(upperDir, { recursive: true }),
        fs.promises.mkdir(lowerDir, { recursive: true })
      ])
      await Promise.all([
        fs.promises.writeFile(path.join(upperDir, 'SKILL.md'), '---\nname: de-AI-writing\n---\n'),
        fs.promises.writeFile(path.join(lowerDir, 'SKILL.md'), '---\nname: de-ai-writing\n---\n')
      ])

      await expect(skillInstallArchive.resolveSkillsShDescriptor(distinctRepo, 'de-AI-writing')).resolves.toEqual({
        matchedDir: await fs.promises.realpath(upperDir),
        aliasMembers: []
      })
      await expect(skillInstallArchive.resolveSkillsShDescriptor(distinctRepo, 'de-ai-writing')).resolves.toEqual({
        matchedDir: await fs.promises.realpath(lowerDir),
        aliasMembers: []
      })

      const punctRepo = await createTempDir('skill-repo-punct-alias-')
      const punctDir = path.join(punctRepo, 'Foo--Bar')
      await fs.promises.mkdir(punctDir, { recursive: true })
      await fs.promises.writeFile(path.join(punctDir, 'SKILL.md'), '---\nname: Foo--Bar\n---\n')
      await expect(skillInstallArchive.resolveSkillsShDescriptor(punctRepo, 'foo-bar')).resolves.toEqual({
        matchedDir: await fs.promises.realpath(punctDir),
        aliasMembers: ['Foo--Bar']
      })
      await expect(skillInstallArchive.resolveSkillsShDescriptor(punctRepo, 'Foo--Bar')).resolves.toEqual({
        matchedDir: await fs.promises.realpath(punctDir),
        aliasMembers: ['foo-bar']
      })
    })
  })

  describe('extractZip (zip-slip guard)', () => {
    it('rejects entries that escape the destination dir before extracting', async () => {
      const zipDir = await createTempDir('skill-zipslip-')
      const destDir = await createTempDir('skill-dest-')
      const zip = new JSZip()
      zip.file('SKILL.md', Buffer.from('---\nname: x\n---\n'))
      zip.file('../../../evil-slip-marker.sh', Buffer.from('pwn'))
      const zipPath = path.join(zipDir, 'skill.zip')
      await fs.promises.writeFile(zipPath, await zip.generateAsync({ type: 'nodebuffer' }))

      // node-stream-zip rejects malicious names itself ('Malicious entry') and the
      // explicit guard is defense-in-depth — either layer rejecting satisfies the contract.
      await expect(skillInstallArchive.extractZip(zipPath, destDir)).rejects.toThrow(/zip-slip|Malicious entry/)

      // Nothing was written — not the safe entry, and no marker escaped beside destDir.
      expect(fs.existsSync(path.join(destDir, 'SKILL.md'))).toBe(false)
      expect(fs.existsSync(path.join(destDir, '..', 'evil-slip-marker.sh'))).toBe(false)
    })

    it('extracts a well-formed skill zip', async () => {
      const zipDir = await createTempDir('skill-zip-ok-')
      const destDir = await createTempDir('skill-dest-')
      const zip = new JSZip()
      zip.file('SKILL.md', Buffer.from('---\nname: x\n---\n'))
      zip.file('nested/helper.md', Buffer.from('# helper'))
      const zipPath = path.join(zipDir, 'skill.zip')
      await fs.promises.writeFile(zipPath, await zip.generateAsync({ type: 'nodebuffer' }))

      await skillInstallArchive.extractZip(zipPath, destDir)
      await expect(fs.promises.readFile(path.join(destDir, 'SKILL.md'), 'utf-8')).resolves.toContain('name: x')
    })
  })

  describe('extractZip (case and Unicode collisions)', () => {
    // On a case- or normalization-insensitive filesystem these entries land on one path, so the
    // installed content would depend on the platform and on entry order.
    it.each([
      ['a file differing only in case', ['skill/scripts/setup.sh', 'skill/Scripts/setup.sh']],
      ['a directory entry differing only in case', ['Docs/', 'docs/guide.md']],
      ['names differing only in Unicode composition', ['caf\u00e9/SKILL.md', 'cafe\u0301/SKILL.md']]
    ])('rejects %s before extracting anything', async (_case, entryNames) => {
      const zipDir = await createTempDir('skill-zip-collide-')
      const destDir = await createTempDir('skill-dest-')
      const zip = new JSZip()
      for (const name of entryNames) zip.file(name, Buffer.from(name.endsWith('/') ? '' : `# ${name}`))
      const zipPath = path.join(zipDir, 'skill.zip')
      await fs.promises.writeFile(zipPath, await zip.generateAsync({ type: 'nodebuffer' }))

      await expect(skillInstallArchive.extractZip(zipPath, destDir)).rejects.toThrow('collide')
      await expect(fs.promises.readdir(destDir)).resolves.toEqual([])
    })

    it('checks a deeply nested entry name in linear time', () => {
      const deepName = Array.from({ length: 20_000 }, () => 'a').join('/')

      expect(() => skillInstallArchive.assertNoFoldedPathCollisions([deepName, `${deepName}/b`])).not.toThrow()
    })

    it('extracts same-named files that live in different directories', async () => {
      const zipDir = await createTempDir('skill-zip-ok-')
      const destDir = await createTempDir('skill-dest-')
      const zip = new JSZip()
      zip.file('README.md', Buffer.from('# root'))
      zip.file('docs/readme.md', Buffer.from('# docs'))
      const zipPath = path.join(zipDir, 'skill.zip')
      await fs.promises.writeFile(zipPath, await zip.generateAsync({ type: 'nodebuffer' }))

      await skillInstallArchive.extractZip(zipPath, destDir)
      await expect(fs.promises.readFile(path.join(destDir, 'docs', 'readme.md'), 'utf-8')).resolves.toBe('# docs')
    })
  })
})
