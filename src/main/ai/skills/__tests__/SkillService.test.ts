import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { pathToFileURL } from 'node:url'

import { setupTestDatabase } from '@test-helpers/db'
import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import Database from 'better-sqlite3'
import { eq } from 'drizzle-orm'
import JSZip from 'jszip'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { skillHandlers as dataSkillHandlers } from '@data/api/handlers/skills'
import { agentTable } from '@data/db/schemas/agent'
import { agentGlobalSkillTable } from '@data/db/schemas/agentGlobalSkill'
import { agentSkillTable } from '@data/db/schemas/agentSkill'
import { agentGlobalSkillService } from '@data/services/AgentGlobalSkillService'
import { pluginComponentService } from '@data/services/PluginComponentService'
import { pluginInstallationService } from '@data/services/PluginInstallationService'
import { loggerService } from '@logger'
import { isWin } from '@main/core/platform'
import { skillHandlers } from '@main/ipc/handlers/skill'
import type * as MarkdownParserModule from '@main/utils/markdownParser'
import { findAllSkillDirectories, findSkillMdPath, parseSkillMetadata } from '@main/utils/markdownParser'
import type * as ShellEnvModule from '@main/utils/shellEnv'
import { SKILL_LIST_MEMBERSHIP_DIMENSIONS } from '@shared/data/api/schemas/skills'
import type { DataApiDataChangeEffect } from '@shared/data/api/types'
import { AbsoluteFilePathSchema } from '@shared/types/file'
import type { SkillImportInput, SkillImportPolicy } from '@shared/types/skill'
import { hasSkillRemoteUpdateProvenance } from '@shared/utils/skillMarketplace'

const notifyDataApiDataChangeMock = vi.hoisted(() => vi.fn())

vi.mock('@data/dataApiDataChange', () => ({ notifyDataApiDataChange: notifyDataApiDataChangeMock }))

vi.mock('@main/utils/markdownParser', async (importOriginal) => ({
  ...(await importOriginal<typeof MarkdownParserModule>()),
  parseSkillMetadata: vi.fn(),
  findAllSkillDirectories: vi.fn().mockResolvedValue([]),
  findSkillMdPath: vi.fn()
}))

vi.mock('@main/utils/shellEnv', async (importOriginal) => ({
  ...(await importOriginal<typeof ShellEnvModule>()),
  getShellEnv: vi.fn().mockResolvedValue({})
}))

import { SkillImportError } from '@main/utils/skillErrors'

import * as skillArchive from '../skillArchive'
import * as skillExportPolicy from '../skillExportPolicy'
import { SkillInstaller } from '../SkillInstaller'
import { SkillService } from '../SkillService'

const AGENT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const SKILL_ID_1 = '11111111-1111-4111-8111-111111111111'
const SKILL_ID_2 = '22222222-2222-4222-8222-222222222222'
const SKILL_ID_BUILTIN = '33333333-3333-4333-8333-333333333333'

describe('SkillService', () => {
  const dbh = setupTestDatabase()
  const tempDirs: string[] = []

  function seedPluginInstallation(id: string) {
    dbh.db.transaction((tx) => {
      pluginInstallationService.upsertTx(tx, {
        id,
        source: 'local',
        digest: `digest-${id}`
      })
    })
  }

  async function createTempDir(prefix: string) {
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
  }

  afterEach(async () => {
    vi.unstubAllEnvs()
    await Promise.all(tempDirs.splice(0).map((dir) => fs.promises.rm(dir, { recursive: true, force: true })))
  })

  beforeEach(() => {
    MockMainPreferenceServiceUtils.resetMocks()
  })

  async function seedAgent() {
    await dbh.db.insert(agentTable).values({
      id: AGENT_ID,
      type: 'claude-code',
      name: 'Test Agent',
      instructions: 'You are a helpful assistant.',
      model: null,
      orderKey: 'a0'
    })
  }

  async function seedSkills() {
    await dbh.db.insert(agentGlobalSkillTable).values([
      {
        id: SKILL_ID_1,
        name: 'skill-one',
        description: 'Extract web content',
        folderName: 'skill-one',
        source: 'marketplace',
        version: '1.2.3',
        contentHash: 'abc123',
        isEnabled: true
      },
      {
        id: SKILL_ID_2,
        name: 'skill-two',
        description: 'Summarize local documents',
        folderName: 'skill-two',
        source: 'marketplace',
        contentHash: 'def456',
        isEnabled: true
      },
      {
        id: SKILL_ID_BUILTIN,
        name: 'builtin-skill',
        description: 'Builtin helper',
        folderName: 'builtin-skill',
        source: 'builtin',
        contentHash: 'bbb999',
        isEnabled: true
      }
    ])
  }

  describe('real local import validation', () => {
    let root: string
    let service: SkillService

    beforeEach(async () => {
      root = await createTempDir('skill-import-contract-')
      service = new SkillService()
      const parser = await vi.importActual<typeof MarkdownParserModule>('@main/utils/markdownParser')
      vi.mocked(findSkillMdPath).mockImplementation(parser.findSkillMdPath)
      vi.mocked(findAllSkillDirectories).mockImplementation(parser.findAllSkillDirectories)
      vi.mocked(parseSkillMetadata).mockImplementation(parser.parseSkillMetadata)
      vi.spyOn(application, 'getPath').mockImplementation((key: string, filename?: string) => {
        const base = path.join(
          root,
          key === 'feature.agents.skills'
            ? 'library'
            : key === 'feature.plugins.packages'
              ? 'packages'
              : key === 'feature.agents.skills.install.temp'
                ? 'temp'
                : 'mirror'
        )
        return filename ? path.join(base, filename) : base
      })
    })

    afterEach(() => {
      vi.mocked(findSkillMdPath).mockReset()
      vi.mocked(findAllSkillDirectories).mockReset().mockResolvedValue([])
      vi.mocked(parseSkillMetadata).mockReset()
      vi.restoreAllMocks()
    })

    describe('batch import', () => {
      async function directory(relative: string, body = 'original') {
        const folder = path.join(root, relative)
        await fs.promises.mkdir(folder, { recursive: true })
        await fs.promises.writeFile(
          path.join(folder, 'SKILL.md'),
          `---\nname: fixture\ndescription: ${body}\n---\n${body}`
        )
        await fs.promises.writeFile(path.join(folder, 'extra.txt'), body)
        return folder
      }
      function input(id: string, directoryPath: string, kind: 'directory' | 'zip' = 'directory'): SkillImportInput {
        return { id, kind, path: AbsoluteFilePathSchema.parse(directoryPath) }
      }
      async function run(items: SkillImportInput[], policy: SkillImportPolicy) {
        const preview = await service.previewImport({ items, policy })
        const outcomes = await service.applyImport({ items, policy, revision: preview.revision })
        return { preview, outcomes }
      }
      async function seedDirectory(directoryPath: string) {
        const { outcomes } = await run([input('seed', directoryPath)], 'keep_both')
        const result = outcomes[0]
        if (result.status !== 'installed') throw new Error('Failed to seed skill')
        return agentGlobalSkillService.getById(result.skillId)!
      }
      const rows = () => dbh.db.select().from(agentGlobalSkillTable).all()

      it.each([
        ['skip', 1],
        ['skip', 3],
        ['keep_both', 1],
        ['keep_both', 3]
      ] as const)('installs %s imports with %i inputs across filesystems', async (policy, count) => {
        if (policy === 'keep_both') await seedDirectory(await directory('old/first', 'old'))
        const before = rows().map((row) => row.folderName)
        const items: SkillImportInput[] = []
        for (const name of ['first', 'second', 'third'].slice(0, count)) {
          const selected = await directory(`incoming/${name}`, name)
          await fs.promises.mkdir(path.join(selected, 'scripts'))
          await fs.promises.writeFile(path.join(selected, 'scripts', 'run.sh'), `#!/bin/sh\necho ${name}\n`)
          items.push(input(name, selected))
        }
        const rename = fs.promises.rename
        vi.spyOn(fs.promises, 'rename').mockImplementation(async (source, destination) => {
          if (
            String(source).startsWith(path.join(root, 'temp') + path.sep) &&
            String(destination).startsWith(path.join(root, 'library') + path.sep)
          )
            throw Object.assign(new Error('cross-device link not permitted'), { code: 'EXDEV' })
          return rename(source, destination)
        })

        const { preview, outcomes } = await run(items, policy)

        expect(outcomes).toEqual(
          items.map((item, index) => ({
            id: item.id,
            status: 'installed',
            skillId: expect.any(String),
            folderName: preview.items[index].destinationFolder
          }))
        )
        expect(preview.items[0].status).toBe(policy === 'skip' ? 'new' : 'conflict')
        expect(rows()).toHaveLength(before.length + count)
        const installer = new SkillInstaller()
        for (const [index, item] of items.entries()) {
          const folderName = preview.items[index].destinationFolder!
          expect(outcomes[index]).toMatchObject({
            status: 'installed',
            skillId: rows().find((row) => row.folderName === folderName)?.id,
            folderName
          })
          expect(await installer.computeDirectoryHash(path.join(root, 'library', folderName))).toBe(
            await installer.computeDirectoryHash(item.path)
          )
        }
        expect((await fs.promises.readdir(path.join(root, 'library'))).sort()).toEqual(
          [...before, ...preview.items.map((item) => item.destinationFolder!)].sort()
        )
      })

      it('installs identical later content when the earlier conflict is skipped', async () => {
        const installed = await seedDirectory(await directory('old/same', 'A'))
        const items = [
          input('same', await directory('incoming/same', 'B')),
          input('renamed', await directory('incoming/renamed', 'B'))
        ]
        const { preview, outcomes } = await run(items, 'skip')

        expect.soft(preview.items[1]).toMatchObject({ status: 'new', reasons: [], target: null, otherMatches: [] })
        expect(outcomes[0]).toEqual({ id: 'same', status: 'skipped', skillId: installed.id, folderName: 'same' })
        expect(outcomes[1]).toEqual({
          id: 'renamed',
          status: 'installed',
          skillId: expect.any(String),
          folderName: 'renamed'
        })
        expect(rows()).toEqual(
          expect.arrayContaining([expect.objectContaining({ folderName: 'renamed', description: 'B' })])
        )
        expect(await fs.promises.readFile(path.join(root, 'library', 'same', 'extra.txt'), 'utf8')).toBe('A')
        expect(await new SkillInstaller().computeDirectoryHash(path.join(root, 'library', 'renamed'))).toBe(
          await new SkillInstaller().computeDirectoryHash(items[1].path)
        )
      })

      it.each(['skip', 'update'] as const)(
        'installs later content after an unmanaged first destination under %s',
        async (policy) => {
          await directory('library/same', 'unmanaged')
          const items = [
            input('same', await directory('incoming/same', 'B')),
            input('renamed', await directory('incoming/renamed', 'B'))
          ]
          const { preview, outcomes } = await run(items, policy)

          expect.soft(preview.items[1]).toMatchObject({ status: 'new', reasons: [], target: null, otherMatches: [] })
          expect(preview.items[0]).toMatchObject(
            policy === 'update' ? { status: 'blocked', code: 'disk_occupancy' } : { status: 'conflict', target: null }
          )
          expect(outcomes[0]).toMatchObject(
            policy === 'update' ? { status: 'blocked', code: 'disk_occupancy' } : { status: 'skipped' }
          )
          expect(outcomes[1]).toEqual({
            id: 'renamed',
            status: 'installed',
            skillId: expect.any(String),
            folderName: 'renamed'
          })
          expect(rows()).toEqual([expect.objectContaining({ folderName: 'renamed', description: 'B' })])
          expect(await fs.promises.readFile(path.join(root, 'library', 'same', 'extra.txt'), 'utf8')).toBe('unmanaged')
          expect(await new SkillInstaller().computeDirectoryHash(path.join(root, 'library', 'renamed'))).toBe(
            await new SkillInstaller().computeDirectoryHash(items[1].path)
          )
        }
      )

      it('preserves a concurrent new directory created during an earlier update', async () => {
        const installed = await seedDirectory(await directory('old/first', 'old'))
        const items = [
          input('first', await directory('incoming/first', 'replacement')),
          input('second', await directory('incoming/second', 'second')),
          input('third', await directory('incoming/third', 'third'))
        ]
        const preview = await service.previewImport({ items, policy: 'update' })
        expect(preview.items[0].target).toMatchObject({ kind: 'installed', id: installed.id })
        expect(preview.items[1].status).toBe('new')
        const folder = preview.items[1].destinationFolder!
        const destination = path.join(root, 'library', folder)
        const descriptor = '---\nname: concurrent\n---\nAgent-authored skill'
        const sentinel = Buffer.from('concurrent author sentinel: do not replace\n')
        const installer = (service as unknown as { installer: SkillInstaller }).installer
        const prepareInstall = installer.prepareInstall.bind(installer)
        vi.spyOn(installer, 'prepareInstall').mockImplementationOnce(async (...args) => {
          await fs.promises.mkdir(destination)
          await fs.promises.writeFile(path.join(destination, 'SKILL.md'), descriptor)
          await fs.promises.writeFile(path.join(destination, 'sentinel.txt'), sentinel)
          return prepareInstall(...args)
        })

        const outcomes = await service.applyImport({ items, policy: 'update', revision: preview.revision })
        expect.soft(outcomes[1]).toMatchObject({ status: 'error', code: 'publish_failed', retryable: true })
        expect(fs.existsSync(destination)).toBe(true)
        expect
          .soft(await fs.promises.readFile(path.join(destination, 'sentinel.txt')).catch(() => null))
          .toEqual(sentinel)
        expect.soft(await fs.promises.readFile(path.join(destination, 'SKILL.md'), 'utf8')).toBe(descriptor)
        expect.soft(agentGlobalSkillService.listAll().some((row) => row.folderName === folder)).toBe(false)
        expect(outcomes[0]).toMatchObject({ status: 'updated', skillId: installed.id })
        expect(outcomes[2]).toMatchObject({ status: 'installed', folderName: 'third' })
      })

      it.each(['skip', 'keep_both'] as const)(
        'preserves a concurrent destination under %s while continuing the batch',
        async (policy) => {
          if (policy === 'keep_both') await seedDirectory(await directory('old/second', 'old'))
          const items = [
            input('first', await directory('incoming/first', 'first')),
            input('second', await directory('incoming/second', 'second')),
            input('third', await directory('incoming/third', 'third'))
          ]
          const preview = await service.previewImport({ items, policy })
          const folder = preview.items[1].destinationFolder!
          expect(folder).toBe(policy === 'keep_both' ? 'second-2' : 'second')
          const destination = path.join(root, 'library', folder)
          const descriptor = '---\nname: concurrent\n---\nAgent-authored skill'
          const sentinel = Buffer.from('concurrent author sentinel: do not replace\n')
          const linkMirror = service.linkMirror.bind(service)
          vi.spyOn(service, 'linkMirror').mockImplementationOnce(async (...args) => {
            await fs.promises.mkdir(destination)
            await fs.promises.writeFile(path.join(destination, 'SKILL.md'), descriptor)
            await fs.promises.writeFile(path.join(destination, 'sentinel.txt'), sentinel)
            return linkMirror(...args)
          })

          const outcomes = await service.applyImport({ items, policy, revision: preview.revision })
          expect.soft(outcomes[1]).toMatchObject({ status: 'error', code: 'publish_failed', retryable: true })
          expect(fs.existsSync(destination)).toBe(true)
          expect
            .soft(await fs.promises.readFile(path.join(destination, 'sentinel.txt')).catch(() => null))
            .toEqual(sentinel)
          expect.soft(await fs.promises.readFile(path.join(destination, 'SKILL.md'), 'utf8')).toBe(descriptor)
          expect.soft(agentGlobalSkillService.listAll().some((row) => row.folderName === folder)).toBe(false)
          expect(outcomes[0]).toMatchObject({ status: 'installed', folderName: 'first' })
          expect(outcomes[2]).toMatchObject({ status: 'installed', folderName: 'third' })
        }
      )

      it('reports a plain file selected as a directory as unavailable', async () => {
        const selected = path.join(root, 'plain-file')
        await fs.promises.writeFile(selected, 'not a directory')
        const preview = await service.previewImport({ items: [input('file', selected)], policy: 'skip' })
        expect(preview.items[0]).toMatchObject({ status: 'invalid', code: 'directory_not_found' })
      })

      it('reports a directory removed after preview as unavailable in preview and apply', async () => {
        const selected = await directory('incoming/removed')
        const items = [input('removed', selected)]
        const first = await service.previewImport({ items, policy: 'skip' })
        expect(first.items[0].status).toBe('new')
        await fs.promises.rm(selected, { recursive: true })

        const preview = await service.previewImport({ items, policy: 'skip' })
        expect.soft(preview.items[0]).toMatchObject({ status: 'invalid', code: 'directory_not_found' })
        expect(await service.applyImport({ items, policy: 'skip', revision: preview.revision })).toEqual([
          { id: 'removed', status: 'error', code: 'directory_not_found', retryable: false }
        ])
        expect(rows()).toEqual([])
      })

      it('reports a directory removed between availability validation and realpath as unavailable', async () => {
        const selected = await directory('incoming/removed-during-scan')
        const realpath = fs.promises.realpath
        vi.spyOn(fs.promises, 'realpath').mockImplementation(async (...args) => {
          if (String(args[0]) === selected) await fs.promises.rm(selected, { recursive: true, force: true })
          return realpath(...args)
        })
        const preview = await service.previewImport({ items: [input('removed', selected)], policy: 'skip' })
        expect(preview.items[0]).toMatchObject({ status: 'invalid', code: 'directory_not_found' })
      })

      describe('symlinked staging directory', () => {
        beforeEach(async () => {
          const real = path.join(root, 'tmp-real')
          const alias = path.join(root, 'tmp-alias')
          await fs.promises.mkdir(real)
          await fs.promises.symlink(real, alias, 'dir')
          await fs.promises.symlink(alias, path.join(root, 'temp'), 'dir')
        })

        it('keeps root ZIP revisions and archive-derived folders stable through preview and confirmation', async () => {
          const selected = path.join(root, 'Alias Skill.zip')
          const zip = new JSZip()
          zip.file('SKILL.md', Buffer.from('---\nname: fixture\ndescription: symlink staging\n---\nbody'))
          await fs.promises.writeFile(selected, await zip.generateAsync({ type: 'nodebuffer' }))
          const items = [input('zip', selected, 'zip')]

          const first = await service.previewImport({ items, policy: 'keep_both' })
          const second = await service.previewImport({ items, policy: 'keep_both' })
          expect(second.revision).toBe(first.revision)
          expect(first.items[0].destinationFolder).not.toBe('extracted')
          expect(first.items[0].destinationFolder).toBe('Alias_Skill')
          expect(second.items[0].destinationFolder).toBe('Alias_Skill')

          const outcomes = await service.applyImport({ items, policy: 'keep_both', revision: first.revision })
          expect(outcomes).not.toEqual(expect.arrayContaining([expect.objectContaining({ code: 'stale_plan' })]))
          expect(outcomes).toEqual([
            expect.objectContaining({ id: 'zip', status: 'installed', folderName: 'Alias_Skill' })
          ])
          expect(rows()).toEqual([expect.objectContaining({ folderName: 'Alias_Skill' })])
        })
      })

      it.each(['skip', 'update', 'keep_both'] as const)(
        'applies %s to both conflicts after a new first item',
        async (policy) => {
          const first = await seedDirectory(await directory('old/one', 'old one'))
          const second = await seedDirectory(await directory('old/two', 'old two'))
          const items = [
            input('new', await directory('new/three', 'three')),
            input('one', await directory('new/one', 'new one')),
            input('two', await directory('new/two', 'new two'))
          ]
          const { preview, outcomes } = await run(items, policy)
          expect(preview.items.map((item) => item.status)).toEqual(['new', 'conflict', 'conflict'])
          expect(outcomes.map((item) => item.status)).toEqual([
            'installed',
            policy === 'skip' ? 'skipped' : policy === 'update' ? 'updated' : 'installed',
            policy === 'skip' ? 'skipped' : policy === 'update' ? 'updated' : 'installed'
          ])
          expect(rows()).toHaveLength(policy === 'keep_both' ? 5 : 3)
          for (const skill of [first, second]) {
            expect(
              await fs.promises.readFile(path.join(service.getInstalledSkillDirectory(skill), 'extra.txt'), 'utf8')
            ).toBe(`${policy === 'update' ? 'new' : 'old'} ${skill.folderName}`)
          }
          if (policy === 'keep_both') {
            expect(rows().map((row) => row.folderName)).toEqual(expect.arrayContaining(['one-2', 'two-2', 'three']))
            expect(await fs.promises.readFile(path.join(root, 'mirror', 'two-2', 'extra.txt'), 'utf8')).toBe('new two')
          }
        }
      )

      it.each([
        ['directory', 'stale'],
        ['directory', 'descriptor'],
        ['zip', 'stale'],
        ['zip', 'descriptor']
      ] as const)(
        'detects renamed identical %s against live content with a %s baseline without backfilling',
        async (kind, baseline) => {
          const installed = await seedDirectory(await directory('old/original'))
          const baselineHash =
            baseline === 'descriptor'
              ? createHash('sha256')
                  .update(
                    await fs.promises.readFile(path.join(service.getInstalledSkillDirectory(installed), 'SKILL.md'))
                  )
                  .digest('hex')
              : `dir-sha256-v1:${'0'.repeat(64)}`
          agentGlobalSkillService.update(installed.id, { contentHash: baselineHash, isEnabled: false })
          const renamed = await directory('incoming/renamed')
          let selected = renamed
          if (kind === 'zip') {
            selected = path.join(root, 'renamed.zip')
            const zip = new JSZip()
            for (const file of await fs.promises.readdir(renamed))
              zip.file('renamed/' + file, await fs.promises.readFile(path.join(renamed, file)))
            await fs.promises.writeFile(selected, await zip.generateAsync({ type: 'nodebuffer' }))
          }
          const before = rows()
          const { preview, outcomes } = await run([input('renamed', selected, kind)], 'skip')
          expect(preview.items[0]).toMatchObject({
            status: 'conflict',
            reasons: ['identical_content'],
            target: { kind: 'installed', id: installed.id }
          })
          expect(outcomes).toEqual([
            { id: 'renamed', status: 'skipped', skillId: installed.id, folderName: 'original' }
          ])
          expect(rows()).toEqual(before)
        }
      )

      it('detects identical content in a plugin package without replacing the managed skill', async () => {
        const folder = await directory('packages/scoped-plugin/skills/one')
        seedPluginInstallation('scoped-plugin')
        const skill = agentGlobalSkillService.insert({
          name: 'Scoped One',
          folderName: 'scoped-plugin--one',
          source: 'plugin',
          contentHash: 'hash'
        })
        dbh.db.transaction((tx) => {
          pluginComponentService.upsertTx(tx, {
            pluginId: 'scoped-plugin',
            kind: 'skill',
            componentKey: 'one',
            targetId: skill.id,
            relativePath: 'skills/one'
          })
        })
        const { preview, outcomes } = await run([input('copy', await directory('incoming/renamed'))], 'update')
        expect(preview.items[0]).toMatchObject({ reasons: ['identical_content'], target: { id: skill.id } })
        expect(outcomes[0].status).toBe('blocked')
        expect(rows()).toEqual([expect.objectContaining({ id: skill.id, source: 'plugin' })])
        expect(await fs.promises.readFile(path.join(folder, 'extra.txt'), 'utf8')).toBe('original')
      })

      it('updates across local origins only with explicit update', async () => {
        const installed = await seedDirectory(await directory('old/same', 'old'))
        const incoming = await directory('new/same', 'new')
        expect((await run([input('same', incoming)], 'skip')).outcomes[0].status).toBe('skipped')
        const { outcomes } = await run([input('same', incoming)], 'update')
        expect(outcomes).toEqual([{ id: 'same', status: 'updated', skillId: installed.id, folderName: 'same' }])
        expect(rows()[0]).toMatchObject({
          source: 'local',
          sourceUrl: pathToFileURL(await fs.promises.realpath(incoming)).href,
          description: 'new'
        })
      })

      it.each(['marketplace', 'system'])(
        'detaches %s provenance and preserves row identity, global enablement and disabled joins',
        async (source) => {
          const installed = await seedDirectory(await directory('old/StoredCase', 'old'))
          await seedAgent()
          agentGlobalSkillService.upsertJoin(AGENT_ID, installed.id, false)
          agentGlobalSkillService.update(installed.id, {
            source,
            namespace: 'trusted-origin',
            sourceUrl: 'https://github.com/owner/repo/blob/main/SKILL.md',
            isEnabled: true
          })
          const before = rows()[0]
          const incoming = await directory('incoming/storedcase', 'new')
          const items = [input('replacement', incoming)]
          const preview = await service.previewImport({ items, policy: 'update' })
          expect(preview.items[0]).toMatchObject({
            destinationFolder: 'StoredCase',
            provenanceChange: { from: source, to: 'local' }
          })
          // A global toggle after Preview must survive Apply without making the content plan stale.
          agentGlobalSkillService.update(installed.id, { isEnabled: false })
          expect((await service.applyImport({ items, policy: 'update', revision: preview.revision }))[0].status).toBe(
            'updated'
          )
          expect(rows()[0]).toMatchObject({
            id: installed.id,
            folderName: 'StoredCase',
            createdAt: before.createdAt,
            isEnabled: false,
            source: 'local',
            sourceUrl: pathToFileURL(await fs.promises.realpath(incoming)).href,
            namespace: null,
            description: 'new'
          })
          expect(agentGlobalSkillService.listJoinBySkill(installed.id)).toEqual([
            { agentId: AGENT_ID, isEnabled: false }
          ])
          expect(hasSkillRemoteUpdateProvenance(rows()[0])).toBe(false)
        }
      )

      it('keeps prospective relationships after an earlier update changes original content', async () => {
        const items = [
          input('a', await directory('a/same', 'a')),
          input('b', await directory('b/same', 'b')),
          input('c', await directory('c/renamed', 'a'))
        ]
        const { preview, outcomes } = await run(items, 'update')
        expect(preview.items[1].target).toMatchObject({ kind: 'input', id: 'a' })
        expect(preview.items[2].target).toMatchObject({ kind: 'input', id: 'a' })
        expect(outcomes.map((item) => item.status)).toEqual(['installed', 'updated', 'updated'])
        expect(rows()).toHaveLength(1)
        expect(rows()[0]).toMatchObject({ folderName: 'same', description: 'a' })
      })

      it('reports dependency errors after a predecessor publication fails', async () => {
        const items = [
          input('a', await directory('a/same')),
          input('b', await directory('b/same')),
          input('c', await directory('c/renamed'))
        ]
        const preview = await service.previewImport({ items, policy: 'update' })
        const mkdir = fs.promises.mkdir
        vi.spyOn(fs.promises, 'mkdir').mockImplementation(async (...args: Parameters<typeof mkdir>) => {
          if (String(args[0]) === path.join(root, 'library', 'same')) throw new Error('publication failure')
          return mkdir(...args)
        })
        expect(await service.applyImport({ items, policy: 'update', revision: preview.revision })).toEqual([
          { id: 'a', status: 'error', code: 'publish_failed', retryable: true },
          { id: 'b', status: 'error', code: 'dependency_failed', retryable: true },
          { id: 'c', status: 'error', code: 'dependency_failed', retryable: true }
        ])
        expect(rows()).toEqual([])
        expect(fs.existsSync(path.join(root, 'library', 'renamed'))).toBe(false)
      })

      it('updates folder target A only when different target B has identical content', async () => {
        const a = await seedDirectory(await directory('old/a', 'old'))
        const b = await seedDirectory(await directory('old/b', 'new'))
        const beforeB = rows().find((row) => row.id === b.id)
        const { preview, outcomes } = await run([input('incoming', await directory('new/a', 'new'))], 'update')
        expect(preview.items[0]).toMatchObject({
          reasons: ['folder_name', 'identical_content'],
          target: { id: a.id },
          otherMatches: [expect.objectContaining({ id: b.id })]
        })
        expect(outcomes[0]).toMatchObject({ status: 'updated', skillId: a.id })
        expect(rows().find((row) => row.id === b.id)).toEqual(beforeB)
      })

      it('chooses identical rows by createdAt then ordinal id and leaves other rows untouched', async () => {
        const ids = [SKILL_ID_2, SKILL_ID_BUILTIN, SKILL_ID_1]
        for (const [index, id] of ids.entries()) {
          await directory(`library/copy${index}`)
          dbh.db
            .insert(agentGlobalSkillTable)
            .values({
              id,
              name: 'same',
              folderName: `copy${index}`,
              source: 'local',
              contentHash: 'stale',
              createdAt: Date.parse(index === 1 ? '2026-01-02' : '2026-01-01')
            })
            .run()
        }
        const untouched = rows().filter((row) => row.id !== SKILL_ID_1)
        const { preview } = await run([input('incoming', await directory('incoming/renamed'))], 'update')
        expect(preview.items[0].target).toMatchObject({ id: SKILL_ID_1 })
        expect(rows().filter((row) => row.id !== SKILL_ID_1)).toEqual(untouched)
      })

      it('allocates one reservation set across case, sanitization and 80-character suffix collisions', async () => {
        const long = 'x'.repeat(80)
        const items = [
          input('a', await directory(`a/${long}`, '1')),
          input('b', await directory(`b/${long}`, '2')),
          input('c', await directory('c/Foo!', '3')),
          input('d', await directory('d/foo?', '4')),
          input('e', await directory(`e/${long.slice(0, 78)}-2`, '5'))
        ]
        const { preview, outcomes } = await run(items, 'keep_both')
        const folders = preview.items.map((item) => item.destinationFolder!)
        expect(folders).toEqual([long, `${'x'.repeat(78)}-2`, 'Foo_', 'foo_-2', `${'x'.repeat(78)}-3`])
        expect(new Set(folders.map((folder) => folder.toLowerCase())).size).toBe(5)
        expect(folders.every((folder) => folder.length <= 80)).toBe(true)
        expect(outcomes.map((item) => item.status)).toEqual(Array(5).fill('installed'))
      })

      it('shortens the base before double-digit suffixes without truncating the suffix', async () => {
        const items: SkillImportInput[] = []
        for (let index = 0; index < 11; index++)
          items.push(input(`${index}`, await directory(`${index}/${'x'.repeat(80)}`, `${index}`)))
        const { preview } = await run(items, 'keep_both')
        expect(preview.items[9].destinationFolder).toBe(`${'x'.repeat(77)}-10`)
        expect(preview.items[10].destinationFolder).toBe(`${'x'.repeat(77)}-11`)
      })

      it('gives root ZIPs a stable archive-derived folder and unnamed display fallback', async () => {
        const selected = path.join(root, 'Stable Name.ZIP')
        const zip = new JSZip()
        zip.file('SKILL.md', Buffer.from('---\ndescription: unnamed\n---\nbody'))
        await fs.promises.writeFile(selected, await zip.generateAsync({ type: 'nodebuffer' }))
        const items = [input('zip', selected, 'zip')]
        const first = await service.previewImport({ items, policy: 'keep_both' })
        expect(await service.previewImport({ items, policy: 'keep_both' })).toEqual(first)
        expect(first.items[0].destinationFolder).toBe('Stable_Name')
        expect((await service.applyImport({ items, policy: 'keep_both', revision: first.revision }))[0]).toMatchObject({
          status: 'installed',
          folderName: 'Stable_Name'
        })
        expect(rows()[0]).toMatchObject({
          name: 'Stable_Name',
          source: 'zip',
          sourceUrl: pathToFileURL(await fs.promises.realpath(selected)).href
        })
        await service.reconcileSkills()
        expect(rows()[0].name).toBe('Stable_Name')
      })

      it.each(['builtin', 'disk', 'ambiguous', 'physical', 'file', 'symlink'] as const)(
        'blocks update of %s targets and permits skip without publishing',
        async (kind) => {
          const incoming = await directory('incoming/taken', 'incoming')
          if (kind === 'disk' || kind === 'physical') await directory('library/taken', 'old')
          else if (kind === 'file') {
            await fs.promises.mkdir(path.join(root, 'library'))
            await fs.promises.writeFile(path.join(root, 'library', 'taken'), 'occupied')
          } else if (kind === 'symlink') {
            await fs.promises.mkdir(path.join(root, 'library'))
            await fs.promises.symlink(incoming, path.join(root, 'library', 'taken'), 'dir')
          } else {
            const installed = await seedDirectory(await directory('old/taken', 'old'))
            if (kind === 'builtin') agentGlobalSkillService.update(installed.id, { source: 'builtin' })
            else
              dbh.db
                .insert(agentGlobalSkillTable)
                .values({ name: 'other', folderName: 'TAKEN', source: 'local', contentHash: 'stale' })
                .run()
          }
          if (kind === 'physical') {
            const originalRead = fs.promises.readdir
            vi.spyOn(fs.promises, 'readdir').mockImplementation((async (...args: Parameters<typeof originalRead>) => {
              const result = await originalRead(...args)
              if (args[0] === path.join(root, 'library'))
                return [...result, { name: 'TAKEN', isDirectory: () => true, isSymbolicLink: () => false }]
              return result
            }) as typeof originalRead)
          }
          const before = rows()
          const { preview, outcomes } = await run([input('x', incoming)], 'update')
          expect(preview.items[0].status).toBe('blocked')
          expect(outcomes[0].status).toBe('blocked')
          expect((await run([input('x', incoming)], 'skip')).outcomes[0].status).toBe('skipped')
          expect(rows()).toEqual(before)
        }
      )

      it.each(['disk', 'ambiguous'] as const)(
        'never falls through %s folder occupancy to an unrelated hash match',
        async (kind) => {
          const identical = await seedDirectory(await directory('old/identical', 'new'))
          await directory('library/taken', 'old')
          if (kind === 'ambiguous') {
            for (const folderName of ['taken', 'TAKEN'])
              dbh.db
                .insert(agentGlobalSkillTable)
                .values({ name: folderName, folderName, source: 'local', contentHash: 'old' })
                .run()
          }
          const before = rows()
          const { preview, outcomes } = await run(
            [input('incoming', await directory('incoming/taken', 'new'))],
            'update'
          )
          expect(preview.items[0]).toMatchObject({
            status: 'blocked',
            target: null,
            otherMatches: expect.arrayContaining([expect.objectContaining({ id: identical.id })])
          })
          expect(outcomes[0].status).toBe('blocked')
          expect(rows()).toEqual(before)
          expect(await fs.promises.readFile(path.join(root, 'library', 'taken', 'extra.txt'), 'utf8')).toBe('old')
        }
      )

      it.each(['input', 'target'] as const)(
        'rejects the whole stale plan after %s edits with zero publications',
        async (edited) => {
          const installed = await seedDirectory(await directory('old/same', 'old'))
          const changed = await directory('incoming/same', 'new')
          const items = [input('first', await directory('new/first', 'first')), input('second', changed)]
          const preview = await service.previewImport({ items, policy: 'update' })
          await fs.promises.writeFile(
            path.join(edited === 'input' ? changed : service.getInstalledSkillDirectory(installed), 'extra.txt'),
            'edited'
          )
          const before = rows()
          expect(await service.applyImport({ items, policy: 'update', revision: preview.revision })).toEqual(
            items.map((item) => ({ id: item.id, status: 'error', code: 'stale_plan', retryable: true }))
          )
          expect(rows()).toEqual(before)
          expect(fs.existsSync(path.join(root, 'library', 'first'))).toBe(false)
        }
      )

      it('emits catalog changes only after successful mutations, never Preview or an all-skip Apply', async () => {
        const installed = await seedDirectory(await directory('old/same', 'old'))
        const effects: DataApiDataChangeEffect[] = []
        notifyDataApiDataChangeMock.mockImplementation((changes: DataApiDataChangeEffect[]) => effects.push(...changes))
        try {
          const items = [input('incoming', await directory('incoming/same', 'new'))]
          const preview = await service.previewImport({ items, policy: 'skip' })
          expect(effects).toEqual([])
          expect((await service.applyImport({ items, policy: 'skip', revision: preview.revision }))[0].status).toBe(
            'skipped'
          )
          expect(effects).toEqual([])
          expect((await run(items, 'update')).outcomes[0].status).toBe('updated')
          expect(effects).toEqual([
            { endpoint: '/skills', kind: 'membership', entityIds: [installed.id] },
            {
              endpoint: '/skills',
              kind: 'membership',
              dimension: SKILL_LIST_MEMBERSHIP_DIMENSIONS.AGENT_ID,
              entityIds: [installed.id]
            },
            { endpoint: '/skills/:skillId', entityIds: [installed.id] }
          ])
        } finally {
          notifyDataApiDataChangeMock.mockReset()
        }
      })

      it.each([
        ['zip', 'zip_missing_skill_md'],
        ['directory', 'directory_missing_skill_md'],
        ['file', 'invalid_zip_file'],
        ['missing', 'invalid_input']
      ] as const)('preserves the invalid-input reason for %s inputs', async (fixture, code) => {
        const selected = path.join(root, fixture === 'zip' ? 'no-skill.zip' : fixture)
        if (fixture === 'zip') {
          const zip = new JSZip()
          zip.file('nested/README.md', Buffer.from('# No skill'))
          await fs.promises.writeFile(selected, await zip.generateAsync({ type: 'nodebuffer' }))
        } else if (fixture === 'directory') {
          await fs.promises.mkdir(selected)
        } else if (fixture === 'file') {
          await fs.promises.writeFile(selected, 'not a ZIP')
        }
        const items = [input(fixture, selected, fixture === 'directory' ? 'directory' : 'zip')]
        const { preview, outcomes } = await run(items, 'keep_both')
        expect(preview.items[0]).toMatchObject({ id: fixture, status: 'invalid', code, destinationFolder: null })
        expect(outcomes).toEqual([{ id: fixture, status: 'error', code, retryable: false }])
        expect(rows()).toHaveLength(0)
      })

      it('returns invalid batch results in order and publishes valid inputs only', async () => {
        const brokenZip = path.join(root, 'broken.zip')
        await fs.promises.writeFile(brokenZip, 'not a zip')
        const empty = path.join(root, 'empty')
        await fs.promises.mkdir(empty)
        const archive = path.join(root, '.ZIP')
        const zip = new JSZip()
        zip.file('SKILL.md', Buffer.from('# unnamed'))
        await fs.promises.writeFile(archive, await zip.generateAsync({ type: 'nodebuffer' }))
        const items = [
          input('bad', brokenZip, 'zip'),
          input('missing', empty),
          input('empty-base', archive, 'zip'),
          input('good', await directory('incoming/good'))
        ]
        const { preview, outcomes } = await run(items, 'keep_both')
        expect(preview.items.map((item) => item.status)).toEqual(['invalid', 'invalid', 'invalid', 'new'])
        expect(outcomes).toEqual([
          { id: 'bad', status: 'error', code: 'invalid_input', retryable: false },
          { id: 'missing', status: 'error', code: 'directory_missing_skill_md', retryable: false },
          { id: 'empty-base', status: 'error', code: 'invalid_input', retryable: false },
          expect.objectContaining({ id: 'good', status: 'installed', folderName: 'good' })
        ])
        expect(rows()).toHaveLength(1)
      })

      it('creates a fresh local copy of a builtin without inheriting provenance or joins', async () => {
        const installed = await seedDirectory(await directory('old/builtin'))
        await seedAgent()
        agentGlobalSkillService.upsertJoin(AGENT_ID, installed.id, false)
        agentGlobalSkillService.update(installed.id, { source: 'builtin', namespace: 'builtin', isEnabled: false })
        const before = rows()[0]
        const { outcomes } = await run([input('copy', await directory('incoming/builtin'))], 'keep_both')
        const outcome = outcomes[0]
        expect(outcome).toMatchObject({ status: 'installed', folderName: 'builtin-2' })
        if (outcome.status !== 'installed') throw new Error('Expected a fresh copy')
        expect(rows().find((row) => row.id === installed.id)).toEqual(before)
        expect(rows().find((row) => row.id === outcome.skillId)).toMatchObject({
          source: 'local',
          namespace: null,
          isEnabled: true
        })
        expect(agentGlobalSkillService.listJoinBySkill(outcome.skillId)).toEqual([])
        expect(await fs.promises.readFile(path.join(root, 'mirror', 'builtin-2', 'extra.txt'), 'utf8')).toBe('original')
      })

      it('stages all inputs before an earlier replacement can alter a later input', async () => {
        const a = await seedDirectory(await directory('old/a', 'a'))
        const b = await seedDirectory(await directory('old/b', 'b'))
        const nested = await directory('library/a/b', 'nested original')
        const changes = [input('replace-a', await directory('another/a', 'replacement')), input('replace-b', nested)]
        const result = await run(changes, 'update')
        expect(result.outcomes).toEqual([
          { id: 'replace-a', status: 'updated', skillId: a.id, folderName: 'a' },
          { id: 'replace-b', status: 'updated', skillId: b.id, folderName: 'b' }
        ])
        expect(await fs.promises.readFile(path.join(root, 'library', 'b', 'extra.txt'), 'utf8')).toBe('nested original')
      })

      it('reports recovery failure explicitly and stops all subsequent publications', async () => {
        const installed = await seedDirectory(await directory('old/a', 'old'))
        const items = [input('a', await directory('incoming/a', 'new')), input('b', await directory('incoming/b', 'b'))]
        const preview = await service.previewImport({ items, policy: 'update' })
        vi.spyOn(service, 'linkMirror').mockRejectedValue(new Error('mirror cannot be restored'))
        expect(await service.applyImport({ items, policy: 'update', revision: preview.revision })).toEqual([
          { id: 'a', status: 'error', code: 'recovery_failed', retryable: false },
          { id: 'b', status: 'error', code: 'recovery_failed', retryable: false }
        ])
        expect(rows().map((row) => row.id)).toEqual([installed.id])
        expect(fs.existsSync(path.join(root, 'library', 'b'))).toBe(false)
        expect(await fs.promises.readFile(path.join(root, 'library', 'a', 'extra.txt'), 'utf8')).toBe('old')
      })

      it.each(['publish', 'database', 'mirror'] as const)(
        'compensates a %s failure across files, row provenance and joins',
        async (step) => {
          const installed = await seedDirectory(await directory('old/same', 'old'))
          await seedAgent()
          agentGlobalSkillService.upsertJoin(AGENT_ID, installed.id, false)
          agentGlobalSkillService.update(installed.id, {
            source: 'system',
            namespace: 'cli',
            sourceUrl: 'file:///old',
            isEnabled: false
          })
          const items = [input('incoming', await directory('incoming/same', 'new'))]
          const preview = await service.previewImport({ items, policy: 'update' })
          const before = rows()[0]
          if (step === 'publish') {
            const copy = fs.promises.copyFile
            vi.spyOn(fs.promises, 'copyFile').mockImplementation(async (source, destination, ...rest) => {
              if (String(destination) === path.join(root, 'library', 'same', 'extra.txt'))
                throw new Error('copy failed')
              return copy(source, destination, ...rest)
            })
          } else if (step === 'database') {
            const update = agentGlobalSkillService.updateTx.bind(agentGlobalSkillService)
            vi.spyOn(agentGlobalSkillService, 'updateTx').mockImplementationOnce((...args) => {
              update(...args)
              throw new Error('db failed after write')
            })
          } else vi.spyOn(service, 'linkMirror').mockRejectedValueOnce(new Error('mirror failed after DB commit'))
          expect((await service.applyImport({ items, policy: 'update', revision: preview.revision }))[0]).toMatchObject(
            { status: 'error', code: 'publish_failed' }
          )
          expect(rows()[0]).toMatchObject({ ...before, updatedAt: expect.any(Number) })
          expect(agentGlobalSkillService.listJoinBySkill(installed.id)).toEqual([
            { agentId: AGENT_ID, isEnabled: false }
          ])
          expect(await fs.promises.readFile(path.join(root, 'library', 'same', 'extra.txt'), 'utf8')).toBe('old')
          expect(await fs.promises.readFile(path.join(root, 'mirror', 'same', 'extra.txt'), 'utf8')).toBe('old')
        }
      )
    })
  })

  describe('external export preference', () => {
    let root: string
    let storage: string
    let mirror: string
    let external: string
    let service: SkillService

    beforeEach(async () => {
      const parser = await vi.importActual<typeof MarkdownParserModule>('@main/utils/markdownParser')
      vi.mocked(findSkillMdPath).mockImplementation(parser.findSkillMdPath)
      root = await createTempDir('external-skill-')
      storage = path.join(root, 'storage')
      mirror = path.join(root, 'mirror')
      external = path.join(root, 'external')
      vi.spyOn(application, 'getPath').mockImplementation((key: string, filename?: string) => {
        const base =
          key === 'feature.agents.skills'
            ? storage
            : key === 'feature.plugins.packages'
              ? path.join(root, 'packages')
              : key === 'feature.agents.claude.skills'
                ? mirror
                : key === 'external.agents.skills'
                  ? external
                  : path.join(root, key)
        return filename ? path.join(base, filename) : base
      })
      for (const name of ['skill-one', 'skill-two']) {
        await fs.promises.mkdir(path.join(storage, name), { recursive: true })
        await fs.promises.writeFile(path.join(storage, name, 'SKILL.md'), '# Skill')
      }
      await dbh.db.insert(agentGlobalSkillTable).values([
        {
          id: SKILL_ID_1,
          name: 'One',
          folderName: 'skill-one',
          source: 'local',
          contentHash: 'hash-one',
          mirrorEnabled: true
        },
        {
          id: SKILL_ID_2,
          name: 'Two',
          folderName: 'skill-two',
          source: 'local',
          contentHash: 'hash-two',
          mirrorEnabled: false
        }
      ])
      service = new SkillService()
    })
    afterEach(() => {
      vi.mocked(findSkillMdPath).mockReset()
      vi.mocked(application.getPath).mockRestore()
    })

    async function seedExportSkill(folderName: string, source: 'builtin' | 'local' = 'builtin', mirrorEnabled = true) {
      const dir = path.join(storage, folderName)
      await fs.promises.mkdir(dir, { recursive: true })
      await fs.promises.writeFile(path.join(dir, 'SKILL.md'), '# Trusted skill')
      const contentHash = await service['computeBuiltinDirectoryHash'](dir)
      return agentGlobalSkillService.insert({ name: folderName, folderName, source, contentHash, mirrorEnabled })
    }

    it.each(skillExportPolicy.CHERRY_RUNTIME_ONLY_BUILTIN_SKILLS)(
      'keeps trusted %s internally and saves enabled without an external export',
      async (name) => {
        MockMainPreferenceServiceUtils.setPreferenceValue('agent.skills.external_export.enabled', true)
        const skill = await seedExportSkill(name, 'builtin', false)
        await expect(service.setMirrorEnabled(skill.id, true)).resolves.toMatchObject({ mirrorEnabled: true })
        await service.syncExternalExports()
        await expect(fs.promises.lstat(path.join(external, name))).rejects.toMatchObject({ code: 'ENOENT' })
        for (const base of [storage, mirror]) {
          expect(await fs.promises.readFile(path.join(base, name, 'SKILL.md'), 'utf8')).toBe('# Trusted skill')
        }
        expect(agentGlobalSkillService.getById(skill.id)?.mirrorEnabled).toBe(true)
      }
    )

    it.each(['find-skills', 'office-transform', 'skill-creator', 'user-skill', 'cherry-browser'])(
      'exports and toggles shareable %s',
      async (name) => {
        MockMainPreferenceServiceUtils.setPreferenceValue('agent.skills.external_export.enabled', true)
        const source = ['user-skill', 'cherry-browser'].includes(name) ? 'local' : 'builtin'
        const skill = await seedExportSkill(name, source)
        await service.linkMirror(name)
        expect(await fs.promises.readFile(path.join(external, name, 'SKILL.md'), 'utf8')).toBe('# Trusted skill')
        await service.setMirrorEnabled(skill.id, false)
        await expect(fs.promises.lstat(path.join(external, name))).rejects.toMatchObject({ code: 'ENOENT' })
        await service.setMirrorEnabled(skill.id, true)
        expect(await fs.promises.readFile(path.join(external, name, 'SKILL.md'), 'utf8')).toBe('# Trusted skill')
      }
    )

    it('removes legacy runtime-only exports idempotently while keeping internal mirrors', async () => {
      MockMainPreferenceServiceUtils.setPreferenceValue('agent.skills.external_export.enabled', true)
      await fs.promises.mkdir(external, { recursive: true })
      for (const name of skillExportPolicy.CHERRY_RUNTIME_ONLY_BUILTIN_SKILLS) {
        await seedExportSkill(name)
        await service.linkMirror(name)
        await fs.promises.symlink(path.join(mirror, name), path.join(external, name), isWin ? 'junction' : 'dir')
      }
      for (let attempt = 0; attempt < 2; attempt++) {
        await service.reconcileSkills()
        expect(agentGlobalSkillService.getById(SKILL_ID_1)).toMatchObject({
          folderName: 'skill-one',
          source: 'local',
          mirrorEnabled: true
        })
        expect(agentGlobalSkillService.getById(SKILL_ID_2)).toMatchObject({
          folderName: 'skill-two',
          source: 'local',
          mirrorEnabled: false
        })
        for (const name of ['skill-one', 'skill-two']) {
          expect(await fs.promises.readFile(path.join(mirror, name, 'SKILL.md'), 'utf8')).toBe('# Skill')
        }
        expect((await fs.promises.lstat(path.join(external, 'skill-one'))).isSymbolicLink()).toBe(true)
        await expect(fs.promises.lstat(path.join(external, 'skill-two'))).rejects.toMatchObject({ code: 'ENOENT' })
        for (const name of skillExportPolicy.CHERRY_RUNTIME_ONLY_BUILTIN_SKILLS) {
          await expect(fs.promises.lstat(path.join(external, name))).rejects.toMatchObject({ code: 'ENOENT' })
          expect(await fs.promises.readFile(path.join(mirror, name, 'SKILL.md'), 'utf8')).toBe('# Trusted skill')
        }
      }
    })

    it.each(['file', 'directory', 'link'])(
      'preserves a user %s at a runtime-only export without conflicts',
      async (kind) => {
        MockMainPreferenceServiceUtils.setPreferenceValue('agent.skills.external_export.enabled', true)
        const skill = await seedExportSkill('cherry-browser')
        await fs.promises.mkdir(external, { recursive: true })
        const target = path.join(external, 'cherry-browser')
        if (kind === 'file') await fs.promises.writeFile(target, 'user file')
        if (kind === 'directory') {
          await fs.promises.mkdir(target)
          await fs.promises.writeFile(path.join(target, 'keep'), 'user directory')
        }
        if (kind === 'link') await fs.promises.symlink(root, target, isWin ? 'junction' : 'dir')
        await service.reconcileSkills()
        await expect(service.setMirrorEnabled(skill.id, true)).resolves.toMatchObject({ mirrorEnabled: true })
        if (kind === 'file') expect(await fs.promises.readFile(target, 'utf8')).toBe('user file')
        if (kind === 'directory')
          expect(await fs.promises.readFile(path.join(target, 'keep'), 'utf8')).toBe('user directory')
        if (kind === 'link') expect(path.resolve(await fs.promises.readlink(target))).toBe(path.resolve(root))
      }
    )

    it('cleans legacy and broken exports on app disable and restores only shareable skills', async () => {
      MockMainPreferenceServiceUtils.setPreferenceValue('agent.skills.external_export.enabled', true)
      const builtin = await seedExportSkill('cherry-browser')
      await service.syncExternalExports()
      await fs.promises.symlink(
        path.join(mirror, 'cherry-browser'),
        path.join(external, 'cherry-browser'),
        isWin ? 'junction' : 'dir'
      )
      await fs.promises.symlink(path.join(mirror, 'orphan'), path.join(external, 'orphan'), isWin ? 'junction' : 'dir')
      await fs.promises.writeFile(path.join(external, 'user-file'), 'keep')
      MockMainPreferenceServiceUtils.setPreferenceValue('agent.skills.external_export.enabled', false)
      await service.syncExternalExports()
      for (const name of ['skill-one', 'cherry-browser', 'orphan']) {
        await expect(fs.promises.lstat(path.join(external, name))).rejects.toMatchObject({ code: 'ENOENT' })
      }
      expect(agentGlobalSkillService.getById(SKILL_ID_1)?.mirrorEnabled).toBe(true)
      expect(agentGlobalSkillService.getById(SKILL_ID_2)?.mirrorEnabled).toBe(false)
      expect(agentGlobalSkillService.getById(builtin.id)?.mirrorEnabled).toBe(true)
      MockMainPreferenceServiceUtils.setPreferenceValue('agent.skills.external_export.enabled', true)
      await service.syncExternalExports()
      expect((await fs.promises.lstat(path.join(external, 'skill-one'))).isSymbolicLink()).toBe(true)
      await expect(fs.promises.lstat(path.join(external, 'cherry-browser'))).rejects.toMatchObject({ code: 'ENOENT' })
      expect(await fs.promises.readFile(path.join(external, 'user-file'), 'utf8')).toBe('keep')
    })

    it.each(['catalog', 'policy'])('disabled cleanup bypasses a throwing %s dependency', async (dependency) => {
      MockMainPreferenceServiceUtils.setPreferenceValue('agent.skills.external_export.enabled', true)
      const spy =
        dependency === 'catalog'
          ? vi.spyOn(agentGlobalSkillService, 'getByFolderName')
          : vi.spyOn(skillExportPolicy, 'isSkillExternallyExportable')
      spy.mockImplementation(() => {
        throw new Error('must not evaluate eligibility')
      })
      try {
        await service['setExportEnabled']('skill-one', false)
        await expect(fs.promises.lstat(external)).rejects.toMatchObject({ code: 'ENOENT' })
        await fs.promises.mkdir(external)
        await fs.promises.symlink(
          path.join(mirror, 'skill-one'),
          path.join(external, 'skill-one'),
          isWin ? 'junction' : 'dir'
        )
        await service['setExportEnabled']('skill-one', false)
        await expect(fs.promises.lstat(path.join(external, 'skill-one'))).rejects.toMatchObject({ code: 'ENOENT' })
      } finally {
        spy.mockRestore()
      }
    })

    it('does not export a missing catalog row and still removes its owned link', async () => {
      MockMainPreferenceServiceUtils.setPreferenceValue('agent.skills.external_export.enabled', true)
      await service['setExportEnabled']('missing', true)
      await expect(fs.promises.lstat(external)).rejects.toMatchObject({ code: 'ENOENT' })
      await fs.promises.mkdir(external)
      await fs.promises.symlink(
        path.join(mirror, 'missing'),
        path.join(external, 'missing'),
        isWin ? 'junction' : 'dir'
      )
      await service['setExportEnabled']('missing', true)
      await expect(fs.promises.lstat(path.join(external, 'missing'))).rejects.toMatchObject({ code: 'ENOENT' })
    })

    it.each([true, false])(
      'keeps runtime-only exports absent after a database failure (previous: %s)',
      async (previous) => {
        MockMainPreferenceServiceUtils.setPreferenceValue('agent.skills.external_export.enabled', true)
        const skill = await seedExportSkill('cherry-browser', 'builtin', previous)
        await service.linkMirror(skill.folderName)
        const competingConnection = new Database(dbh.sqlite.name)
        dbh.sqlite.pragma('busy_timeout = 0')
        competingConnection.exec('BEGIN IMMEDIATE')
        try {
          await expect(service.setMirrorEnabled(skill.id, !previous)).rejects.toThrow('database is locked')
          expect(agentGlobalSkillService.getById(skill.id)?.mirrorEnabled).toBe(previous)
          await expect(fs.promises.lstat(path.join(external, skill.folderName))).rejects.toMatchObject({
            code: 'ENOENT'
          })
          expect(await fs.promises.readFile(path.join(mirror, skill.folderName, 'SKILL.md'), 'utf8')).toBe(
            '# Trusted skill'
          )
        } finally {
          competingConnection.exec('ROLLBACK')
          competingConnection.close()
          dbh.sqlite.pragma('busy_timeout = 5000')
        }
      }
    )

    it('keeps the internal mirror without exporting by default', async () => {
      await service.linkMirror('skill-one')
      await expect(fs.promises.readFile(path.join(mirror, 'skill-one', 'SKILL.md'), 'utf8')).resolves.toBe('# Skill')
      await expect(fs.promises.lstat(path.join(external, 'skill-one'))).rejects.toMatchObject({ code: 'ENOENT' })
    })

    it('preserves per-skill choices while disabling exports and restores only enabled skills', async () => {
      MockMainPreferenceServiceUtils.setPreferenceValue('agent.skills.external_export.enabled', true)
      await service.syncExternalExports()
      expect((await fs.promises.lstat(path.join(external, 'skill-one'))).isSymbolicLink()).toBe(true)
      await expect(fs.promises.lstat(path.join(external, 'skill-two'))).rejects.toMatchObject({ code: 'ENOENT' })
      MockMainPreferenceServiceUtils.setPreferenceValue('agent.skills.external_export.enabled', false)
      await service.syncExternalExports()
      await expect(fs.promises.lstat(path.join(external, 'skill-one'))).rejects.toMatchObject({ code: 'ENOENT' })
      expect(agentGlobalSkillService.getById(SKILL_ID_1)?.mirrorEnabled).toBe(true)
      expect(agentGlobalSkillService.getById(SKILL_ID_2)?.mirrorEnabled).toBe(false)
      MockMainPreferenceServiceUtils.setPreferenceValue('agent.skills.external_export.enabled', true)
      await service.syncExternalExports()
      expect((await fs.promises.lstat(path.join(external, 'skill-one'))).isSymbolicLink()).toBe(true)
      await expect(fs.promises.lstat(path.join(external, 'skill-two'))).rejects.toMatchObject({ code: 'ENOENT' })
    })

    it('removes owned orphan and broken links while preserving user entries', async () => {
      MockMainPreferenceServiceUtils.setPreferenceValue('agent.skills.external_export.enabled', false)
      await fs.promises.mkdir(external, { recursive: true })
      await fs.promises.symlink(path.join(mirror, 'orphan'), path.join(external, 'orphan'), 'dir')
      await fs.promises.writeFile(path.join(external, 'skill-one'), 'user file')
      await fs.promises.mkdir(path.join(external, 'skill-two'))
      await fs.promises.symlink(root, path.join(external, 'user-link'), 'dir')
      await service.syncExternalExports()
      await expect(service.setMirrorEnabled(SKILL_ID_1, true)).resolves.toMatchObject({ mirrorEnabled: true })
      await expect(fs.promises.lstat(path.join(external, 'orphan'))).rejects.toMatchObject({ code: 'ENOENT' })
      expect(await fs.promises.readFile(path.join(external, 'skill-one'), 'utf8')).toBe('user file')
      expect((await fs.promises.stat(path.join(external, 'skill-two'))).isDirectory()).toBe(true)
      expect(await fs.promises.readlink(path.join(external, 'user-link'))).toBe(root)
    })

    it('does not create an export root when disabled and permits saving an enabled choice', async () => {
      MockMainPreferenceServiceUtils.setPreferenceValue('agent.skills.external_export.enabled', false)
      await service.syncExternalExports()
      await service.setMirrorEnabled(SKILL_ID_2, true)
      expect(agentGlobalSkillService.getById(SKILL_ID_2)?.mirrorEnabled).toBe(true)
      await expect(fs.promises.lstat(external)).rejects.toMatchObject({ code: 'ENOENT' })
    })

    it('projects a plugin skill without exporting while disabled and exports it after re-enabling', async () => {
      MockMainPreferenceServiceUtils.setPreferenceValue('agent.skills.external_export.enabled', false)
      const sourceDir = path.join(root, 'packages', 'export-plugin', 'skills', 'skill-three')
      await fs.promises.mkdir(sourceDir, { recursive: true })
      await fs.promises.writeFile(path.join(sourceDir, 'SKILL.md'), '# Skill three')
      const parser = await vi.importActual<typeof MarkdownParserModule>('@main/utils/markdownParser')
      vi.mocked(parseSkillMetadata).mockImplementationOnce(parser.parseSkillMetadata)
      vi.mocked(findSkillMdPath).mockImplementation(parser.findSkillMdPath)

      try {
        seedPluginInstallation('export-plugin')
        const prepared = await service.preparePluginSkillsSync(
          'export-plugin',
          [{ folderName: 'skill-three', relativeDir: 'skills/skill-three', sourceDir, sourceUrl: null }],
          true
        )
        await prepared.commit()

        expect(prepared.skills[0]?.folderName).toBe('export-plugin--skill-three')
        expect(prepared.skills[0]?.sourcePluginSkillPath).toBe('skills/skill-three')
        expect(await fs.promises.realpath(service.getInstalledSkillDirectory(prepared.skills[0]))).toBe(
          await fs.promises.realpath(sourceDir)
        )
      } finally {
        vi.mocked(findSkillMdPath).mockReset()
        vi.mocked(parseSkillMetadata).mockReset()
      }
      expect(await fs.promises.readdir(storage)).not.toContain('export-plugin--skill-three')
      await expect(fs.promises.lstat(path.join(mirror, 'export-plugin--skill-three'))).resolves.toBeDefined()
      if (!isWin) {
        expect(await fs.promises.realpath(path.join(mirror, 'export-plugin--skill-three'))).toBe(
          await fs.promises.realpath(sourceDir)
        )
      }
      const target = path.join(external, 'export-plugin--skill-three')
      await expect(fs.promises.lstat(target)).rejects.toMatchObject({ code: 'ENOENT' })
      await expect(fs.promises.lstat(external)).rejects.toMatchObject({ code: 'ENOENT' })

      MockMainPreferenceServiceUtils.setPreferenceValue('agent.skills.external_export.enabled', true)
      await service.syncExternalExports()

      expect((await fs.promises.lstat(target)).isSymbolicLink()).toBe(true)
      expect(path.resolve(path.dirname(target), await fs.promises.readlink(target))).toBe(
        path.join(mirror, 'export-plugin--skill-three')
      )
    })

    it('continues pruning other links when one unlink fails and reports the failure', async () => {
      MockMainPreferenceServiceUtils.setPreferenceValue('agent.skills.external_export.enabled', false)
      await fs.promises.mkdir(external, { recursive: true })
      const bad = path.join(external, 'bad')
      const good = path.join(external, 'good')
      await fs.promises.symlink(path.join(mirror, 'bad'), bad, 'dir')
      await fs.promises.symlink(path.join(mirror, 'good'), good, 'dir')
      const unlink = fs.promises.unlink.bind(fs.promises)
      const spy = vi
        .spyOn(fs.promises, 'unlink')
        .mockImplementation((target) => (target === bad ? Promise.reject(new Error('denied')) : unlink(target)))
      try {
        await expect(service.syncExternalExports()).rejects.toThrow(/1.*denied/)
        await expect(fs.promises.lstat(good)).rejects.toMatchObject({ code: 'ENOENT' })
      } finally {
        spy.mockRestore()
      }
    })
  })

  describe('exportArchive', () => {
    afterEach(() => vi.mocked(findSkillMdPath).mockReset())

    it('exports the full installed package with binary assets and portable entry paths', async () => {
      await seedSkills()
      const root = await createTempDir('skill-export-')
      const directory = path.join(root, 'skill-one')
      await fs.promises.mkdir(path.join(directory, 'assets'), { recursive: true })
      await fs.promises.writeFile(path.join(directory, 'SKILL.md'), '# Skill one')
      await fs.promises.writeFile(path.join(directory, 'assets', 'image.bin'), Buffer.from([0, 255, 128]))
      await fs.promises.writeFile(path.join(directory, 'run.sh'), '#!/bin/sh\n', { mode: 0o755 })
      vi.mocked(findSkillMdPath).mockResolvedValue(path.join(directory, 'SKILL.md'))
      const getPathSpy = vi
        .spyOn(application, 'getPath')
        .mockImplementation((_key: string, filename?: string) => (filename ? path.join(root, filename) : root))
      try {
        const data = await new SkillService().exportArchive(SKILL_ID_1)
        const zip = await JSZip.loadAsync(data)
        expect(Object.keys(zip.files).sort()).toEqual(['SKILL.md', 'assets/image.bin', 'run.sh'])
        await expect(zip.file('SKILL.md')!.async('string')).resolves.toBe('# Skill one')
        await expect(zip.file('assets/image.bin')!.async('nodebuffer')).resolves.toEqual(Buffer.from([0, 255, 128]))
        if (!isWin) expect(Number(zip.file('run.sh')!.unixPermissions) & 0o777).toBe(0o755)
        await expect(new SkillService().exportArchive('missing')).rejects.toThrow('Skill not found')
      } finally {
        getPathSpy.mockRestore()
      }
    })

    it('rejects directory junctions and oversize files without exporting outside contents', async () => {
      const root = await createTempDir('skill-export-boundary-')
      const directory = path.join(root, 'skill')
      const outside = path.join(root, 'outside')
      await fs.promises.mkdir(directory)
      await fs.promises.mkdir(outside)
      await fs.promises.writeFile(path.join(directory, 'SKILL.md'), '# Skill')
      vi.mocked(findSkillMdPath).mockResolvedValue(path.join(directory, 'SKILL.md'))
      await fs.promises.symlink(outside, path.join(directory, 'escape'), 'junction')
      await expect(skillArchive.exportSkillArchive(directory)).rejects.toThrow('symbolic links')
      await fs.promises.unlink(path.join(directory, 'escape'))
      const large = await fs.promises.open(path.join(directory, 'large.bin'), 'w')
      await large.truncate(skillArchive.MAX_SKILL_SIZE + 1)
      await large.close()
      await expect(skillArchive.exportSkillArchive(directory)).rejects.toThrow('size limit')
    })
  })

  describe('SkillInstaller validation', () => {
    it('classifies a missing descriptor during directory hashing', async () => {
      const root = await createTempDir('skill-installer-hash-')
      const error = await new SkillInstaller().computeDirectoryHash(root).catch((err: unknown) => err)
      expect(error).toBeInstanceOf(SkillImportError)
      expect(error).toMatchObject({ code: 'SKILL_DIRECTORY_NOT_FOUND', message: `SKILL.md not found in ${root}` })
    })
  })

  describe('catalog scopes', () => {
    it('uses physical directories for registered skills with no source URL and excludes junction targets outside system roots', async () => {
      await seedSkills()
      await dbh.db
        .update(agentGlobalSkillTable)
        .set({ source: 'local', sourceUrl: null })
        .where(eq(agentGlobalSkillTable.id, SKILL_ID_1))
      const root = await createTempDir('skill-scopes-')
      const globalRoot = path.join(root, 'global')
      const project = path.join(root, 'project')
      const projectSkill = path.join(project, '.agents', 'skills', 'skill-two')
      await fs.promises.mkdir(path.join(globalRoot, 'skill-one'), { recursive: true })
      await fs.promises.mkdir(path.join(globalRoot, 'unregistered'), { recursive: true })
      await fs.promises.mkdir(projectSkill, { recursive: true })
      await fs.promises.symlink(projectSkill, path.join(globalRoot, 'skill-two'), 'junction')
      const getPathSpy = vi.spyOn(application, 'getPath').mockImplementation((key: string, filename?: string) => {
        const base =
          key === 'feature.agents.skills'
            ? globalRoot
            : key === 'feature.plugins.packages'
              ? path.join(root, 'packages')
              : root
        return filename ? path.join(base, filename) : base
      })
      try {
        const service = new SkillService()
        expect(await service.listCatalog()).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ id: SKILL_ID_1, scope: 'system' }),
            expect.objectContaining({ id: SKILL_ID_2, scope: 'local' }),
            expect.objectContaining({ id: SKILL_ID_BUILTIN, scope: 'builtin' })
          ])
        )
        expect(await service.listCatalog()).toHaveLength(3)
        const filtered = await skillHandlers['skill.list_catalog']({ search: 'skill-two' }, {} as never)
        expect(filtered).toHaveLength(1)
        expect(filtered[0]).toMatchObject({ id: SKILL_ID_2, scope: 'local' })
        const realpathSpy = vi.spyOn(fs.promises, 'realpath').mockRejectedValue(new Error('unavailable filesystem'))
        try {
          expect(await dataSkillHandlers['/skills'].GET({ query: {} })).toHaveLength(3)
        } finally {
          realpathSpy.mockRestore()
        }
      } finally {
        getPathSpy.mockRestore()
      }
    })

    it('classifies package-backed plugin skills under feature.plugins.packages as system scope and rejects traversal', async () => {
      const root = await createTempDir('skill-plugin-scope-')
      const globalRoot = path.join(root, 'skills')
      const packagesRoot = path.join(root, 'packages')
      const packageSkillDir = path.join(packagesRoot, 'scoped-plugin', 'skills', 'one')
      await Promise.all([
        fs.promises.mkdir(globalRoot, { recursive: true }),
        fs.promises.mkdir(packageSkillDir, { recursive: true })
      ])
      await fs.promises.writeFile(path.join(packageSkillDir, 'SKILL.md'), '# Scoped')
      seedPluginInstallation('scoped-plugin')
      const insertedRow = agentGlobalSkillService.insert({
        name: 'Scoped One',
        folderName: 'scoped-plugin--one',
        source: 'plugin',
        contentHash: 'hash'
      })
      dbh.db.transaction((tx) => {
        pluginComponentService.upsertTx(tx, {
          pluginId: 'scoped-plugin',
          kind: 'skill',
          componentKey: 'one',
          targetId: insertedRow.id,
          relativePath: 'skills/one'
        })
      })
      const inserted = agentGlobalSkillService.getById(insertedRow.id)!
      const getPathSpy = vi.spyOn(application, 'getPath').mockImplementation((key: string, filename?: string) => {
        const base =
          key === 'feature.agents.skills'
            ? globalRoot
            : key === 'feature.plugins.packages'
              ? packagesRoot
              : key === 'sys.home'
                ? path.join(root, 'home')
                : path.join(root, key)
        return filename ? path.join(base, filename) : base
      })
      try {
        const service = new SkillService()
        expect(await service.listCatalog()).toEqual([expect.objectContaining({ id: inserted.id, scope: 'system' })])
        expect(service.getInstalledSkillDirectory(inserted)).toBe(path.resolve(packageSkillDir))
        expect(() =>
          service.getInstalledSkillDirectory({
            folderName: 'scoped-plugin--one',
            source: 'plugin',
            sourceUrl: null,
            sourcePluginId: 'scoped-plugin',
            sourcePluginSkillPath: '../escape'
          })
        ).toThrow(/escapes package root/i)
        expect(() =>
          service.getInstalledSkillDirectory({
            folderName: 'scoped-plugin--one',
            source: 'plugin',
            sourceUrl: null,
            sourcePluginId: 'scoped-plugin',
            sourcePluginSkillPath: '/etc/passwd'
          })
        ).toThrow(/Invalid plugin component relative path/i)
        expect(() =>
          service.getInstalledSkillDirectory({
            folderName: 'scoped-plugin--one',
            source: 'plugin',
            sourceUrl: null,
            sourcePluginId: '../bad',
            sourcePluginSkillPath: 'skills/one'
          })
        ).toThrow(/Invalid plugin ID/i)
      } finally {
        getPathSpy.mockRestore()
      }
    })
  })

  describe('list', () => {
    it('filters disabled plugins in SQL only for the agent catalog', async () => {
      const service = new SkillService()
      await seedAgent()
      seedPluginInstallation('disabled')
      pluginInstallationService.setInstallStateTx(dbh.db, 'disabled', 'installed-disabled')
      await dbh.db.insert(agentGlobalSkillTable).values([
        { id: SKILL_ID_1, name: 'one', folderName: 'one', source: 'local', contentHash: 'one', isEnabled: true },
        {
          id: SKILL_ID_2,
          name: 'two',
          folderName: 'two',
          source: 'plugin',
          contentHash: 'two',
          isEnabled: true
        }
      ])
      pluginComponentService.upsertTx(dbh.db, {
        pluginId: 'disabled',
        kind: 'skill',
        componentKey: 'two',
        targetId: SKILL_ID_2,
        relativePath: null
      })

      const counts: number[] = []
      const prepare = dbh.sqlite.prepare.bind(dbh.sqlite)
      const spy = vi.spyOn(dbh.sqlite, 'prepare').mockImplementation((source: string) => {
        const statement = prepare(source)
        if (!source.includes('agent_global_skill')) return statement
        const all = statement.all.bind(statement)
        statement.all = (...params: unknown[]) => {
          const rows = all(...params)
          counts.push(rows.length)
          return rows
        }
        return statement
      })
      try {
        expect(await service.list({ agentId: AGENT_ID })).toMatchObject([{ id: SKILL_ID_1 }])
      } finally {
        spy.mockRestore()
      }

      const global = await service.list()
      expect(global).toHaveLength(2)
      expect(global.find((skill) => skill.id === SKILL_ID_2)?.isGlobalEnabled).toBe(false)
      expect(counts).toEqual([1])
    })

    it('returns empty array when no skills installed', async () => {
      const skillService = new SkillService()
      await expect(skillService.list()).resolves.toEqual([])
    })

    it('returns all skills with isEnabled: false when no agentId provided', async () => {
      const skillService = new SkillService()
      await seedSkills()

      const result = await skillService.list()

      expect(result).toHaveLength(3)
      expect(result.every((s) => s.isEnabled === false)).toBe(true)
      expect(result.map((s) => s.name)).toContain('skill-one')
    })

    it('returns source metadata tags and does not expose user tags', async () => {
      const skillService = new SkillService()
      await seedSkills()
      await dbh.db
        .update(agentGlobalSkillTable)
        .set({ tags: ['source-ai'] })
        .where(eq(agentGlobalSkillTable.id, SKILL_ID_1))

      const result = await skillService.list()
      const skill = result.find((s) => s.id === SKILL_ID_1)

      expect(skill?.sourceTags).toEqual(['source-ai'])
      expect('tags' in (skill as object)).toBe(false)
    })

    it('reflects per-agent enablement when agentId is provided', async () => {
      const skillService = new SkillService()
      await seedAgent()
      await seedSkills()
      // Enable skill-one for the agent
      await dbh.db.insert(agentSkillTable).values({
        agentId: AGENT_ID,
        skillId: SKILL_ID_1,
        isEnabled: true
      })

      const result = await skillService.list({ agentId: AGENT_ID })

      expect(result).toHaveLength(3)
      const one = result.find((s) => s.id === SKILL_ID_1)
      const two = result.find((s) => s.id === SKILL_ID_2)
      expect(one?.isEnabled).toBe(true)
      expect(two?.isEnabled).toBe(false)
    })

    it('keeps the global state separate and lets it override an agent enablement without erasing it', async () => {
      const skillService = new SkillService()
      await seedAgent()
      await seedSkills()
      await dbh.db.insert(agentSkillTable).values({
        agentId: AGENT_ID,
        skillId: SKILL_ID_1,
        isEnabled: true
      })
      const disabledSkill = agentGlobalSkillService.updateGlobalEnabled(SKILL_ID_1, false)

      const globallyListed = await skillService.list()
      const agentListed = await skillService.list({ agentId: AGENT_ID })
      const storedPreference = dbh.db
        .select()
        .from(agentSkillTable)
        .where(eq(agentSkillTable.skillId, SKILL_ID_1))
        .get()

      expect(disabledSkill?.isGlobalEnabled).toBe(false)
      expect(notifyDataApiDataChangeMock).toHaveBeenCalledWith([
        { endpoint: '/skills', kind: 'projection', entityIds: [SKILL_ID_1] },
        { endpoint: '/skills', kind: 'membership', dimension: 'agentId', entityIds: [SKILL_ID_1] },
        { endpoint: '/skills/:skillId', entityIds: [SKILL_ID_1] }
      ])
      const emittedEffects = notifyDataApiDataChangeMock.mock.calls[0]?.[0] as DataApiDataChangeEffect[]
      const membershipEffect = emittedEffects.find((effect) => effect.kind === 'membership')
      expect(Object.values(SKILL_LIST_MEMBERSHIP_DIMENSIONS)).toContain(membershipEffect?.dimension)
      expect(globallyListed.find((skill) => skill.id === SKILL_ID_1)?.isGlobalEnabled).toBe(false)
      expect(agentListed.find((skill) => skill.id === SKILL_ID_1)).toBeUndefined()
      expect(storedPreference?.isEnabled).toBe(true)
    })

    it('an explicit disabled row for a builtin skill overrides the enabled-by-default fallback', async () => {
      const skillService = new SkillService()
      await seedAgent()
      await seedSkills()
      await dbh.db.insert(agentSkillTable).values({
        agentId: AGENT_ID,
        skillId: SKILL_ID_BUILTIN,
        isEnabled: false
      })

      const result = await skillService.list({ agentId: AGENT_ID })

      expect(result.find((s) => s.id === SKILL_ID_BUILTIN)?.isEnabled).toBe(false)
    })

    it('filters by search against name or description in the database', async () => {
      const skillService = new SkillService()
      await seedSkills()

      const byName = await skillService.list({ search: 'two' })
      const byDescription = await skillService.list({ search: 'web content' })

      expect(byName.map((s) => s.id)).toEqual([SKILL_ID_2])
      expect(byDescription.map((s) => s.id)).toEqual([SKILL_ID_1])
    })

    it('treats LIKE wildcards in search as literal characters', async () => {
      const skillService = new SkillService()
      await seedSkills()
      await dbh.db
        .update(agentGlobalSkillTable)
        .set({ name: 'percent-%-skill' })
        .where(eq(agentGlobalSkillTable.id, SKILL_ID_1))

      const result = await skillService.list({ search: '%' })

      expect(result.map((s) => s.id)).toEqual([SKILL_ID_1])
    })
  })

  describe('getById', () => {
    it('returns null when skill does not exist', async () => {
      const skillService = new SkillService()
      await expect(skillService.getById('nonexistent')).resolves.toBeNull()
    })

    it('returns the skill when found', async () => {
      const skillService = new SkillService()
      await seedSkills()

      const result = await skillService.getById(SKILL_ID_1)

      expect(result).toMatchObject({
        id: SKILL_ID_1,
        name: 'skill-one',
        folderName: 'skill-one',
        source: 'marketplace',
        version: '1.2.3'
      })
      expect('tags' in (result as object)).toBe(false)
    })
  })

  describe('listLocal', () => {
    beforeEach(() => {
      vi.mocked(parseSkillMetadata).mockClear()
      vi.mocked(parseSkillMetadata).mockImplementation(async (skillPath, sourcePath) => ({
        sourcePath,
        filename: path.basename(skillPath),
        name: path.basename(skillPath),
        description: `${sourcePath} description`,
        category: 'skills',
        type: 'skill',
        command: '',
        version: '1.0.0',
        size: 0,
        contentHash: 'hash'
      }))
    })

    it('lists user-owned local skill directories and symlinked directories', async () => {
      const skillService = new SkillService()
      const workdir = await createTempDir('skill-local-workdir-')
      const skillsDir = path.join(workdir, '.claude', 'skills')
      const externalSkillDir = await createTempDir('skill-local-external-')
      await fs.promises.mkdir(path.join(skillsDir, 'plain-skill'), { recursive: true })
      await fs.promises.writeFile(path.join(skillsDir, 'plain-skill', 'SKILL.md'), '# Plain skill')
      await fs.promises.writeFile(path.join(externalSkillDir, 'SKILL.md'), '# Linked skill')
      await fs.promises.symlink(externalSkillDir, path.join(skillsDir, 'linked-skill'), 'junction')

      const result = await skillService.listLocal(workdir)

      expect(result.map((skill) => skill.filename).sort()).toEqual(['linked-skill', 'plain-skill'])
    })

    it('discovers .agents skills and keeps .claude precedence for duplicate folder names', async () => {
      const skillService = new SkillService()
      const workdir = await createTempDir('skill-local-workdir-')
      const claudeSkill = path.join(workdir, '.claude', 'skills', 'shared-skill')
      const agentSharedSkill = path.join(workdir, '.agents', 'skills', 'shared-skill')
      const agentOnlySkill = path.join(workdir, '.agents', 'skills', 'agent-only')
      await Promise.all([
        fs.promises.mkdir(claudeSkill, { recursive: true }),
        fs.promises.mkdir(agentSharedSkill, { recursive: true }),
        fs.promises.mkdir(agentOnlySkill, { recursive: true })
      ])
      await Promise.all([
        fs.promises.writeFile(path.join(claudeSkill, 'SKILL.md'), '# Claude skill'),
        fs.promises.writeFile(path.join(agentSharedSkill, 'SKILL.md'), '# Agent shared skill'),
        fs.promises.writeFile(path.join(agentOnlySkill, 'SKILL.md'), '# Agent-only skill')
      ])

      const result = await skillService.listLocal(workdir)

      expect(result.map((skill) => skill.filename).sort()).toEqual(['agent-only', 'shared-skill'])
      expect(parseSkillMetadata).toHaveBeenCalledWith(claudeSkill, 'shared-skill', 'skills', {
        calculateSize: false
      })
      expect(parseSkillMetadata).not.toHaveBeenCalledWith(
        agentSharedSkill,
        expect.anything(),
        expect.anything(),
        expect.anything()
      )
    })

    it('skips Cherry-managed skill symlinks that point to the global skill storage', async () => {
      const skillService = new SkillService()
      const workdir = await createTempDir('skill-local-workdir-')
      const skillsDir = path.join(workdir, '.claude', 'skills')
      const globalSkillsRoot = await createTempDir('skill-global-root-')
      const managedSkillDir = path.join(globalSkillsRoot, 'managed-skill')
      await fs.promises.mkdir(managedSkillDir, { recursive: true })
      await fs.promises.writeFile(path.join(managedSkillDir, 'SKILL.md'), '# Managed skill')
      await fs.promises.mkdir(skillsDir, { recursive: true })
      await fs.promises.symlink(managedSkillDir, path.join(skillsDir, 'managed-skill'), 'junction')
      const getPathSpy = vi.spyOn(application, 'getPath').mockImplementation((key: string, filename?: string) => {
        if (key === 'feature.agents.skills') {
          return filename ? path.join(globalSkillsRoot, filename) : globalSkillsRoot
        }
        return filename ? `/mock/${key}/${filename}` : `/mock/${key}`
      })

      try {
        const result = await skillService.listLocal(workdir)

        expect(result).toEqual([])
        expect(parseSkillMetadata).not.toHaveBeenCalled()
      } finally {
        getPathSpy.mockRestore()
      }
    })

    it('warns and skips broken local skill symlinks', async () => {
      const warnSpy = vi.spyOn(loggerService.withContext('SkillService'), 'warn').mockImplementation(() => undefined)
      const skillService = new SkillService()
      const workdir = await createTempDir('skill-local-workdir-')
      const skillsDir = path.join(workdir, '.claude', 'skills')
      await fs.promises.mkdir(skillsDir, { recursive: true })
      await fs.promises.symlink(path.join(workdir, 'missing-target'), path.join(skillsDir, 'broken-skill'), 'junction')

      try {
        const result = await skillService.listLocal(workdir)

        expect(result).toEqual([])
      } finally {
        warnSpy.mockRestore()
      }
    })
  })

  describe('listLocalFolderNames', () => {
    it('returns valid local skill folder names without parsing metadata', async () => {
      vi.mocked(parseSkillMetadata).mockClear()
      const skillService = new SkillService()
      const workdir = await createTempDir('skill-local-names-workdir-')
      const skillsDir = path.join(workdir, '.claude', 'skills')
      await Promise.all([
        fs.promises.mkdir(path.join(skillsDir, 'valid-skill'), { recursive: true }),
        fs.promises.mkdir(path.join(skillsDir, 'missing-skill-md'), { recursive: true })
      ])
      vi.mocked(findSkillMdPath).mockImplementation(async (skillPath) =>
        skillPath.endsWith('valid-skill') ? path.join(skillPath, 'SKILL.md') : null
      )

      const result = await skillService.listLocalFolderNames(workdir)

      expect(result).toEqual(['valid-skill'])
      expect(parseSkillMetadata).not.toHaveBeenCalled()
    })
  })

  describe('listLocalSkillPaths', () => {
    it('returns valid skill directories from both workspace roots', async () => {
      const skillService = new SkillService()
      const workdir = await createTempDir('skill-local-paths-workdir-')
      const claudeSkill = path.join(workdir, '.claude', 'skills', 'claude-skill')
      const agentSkill = path.join(workdir, '.agents', 'skills', 'agent-skill')
      await Promise.all([
        fs.promises.mkdir(claudeSkill, { recursive: true }),
        fs.promises.mkdir(agentSkill, { recursive: true })
      ])
      vi.mocked(findSkillMdPath).mockImplementation(async (skillPath) => path.join(skillPath, 'SKILL.md'))

      await expect(skillService.listLocalSkillPaths(workdir)).resolves.toEqual([claudeSkill, agentSkill])
    })
  })

  describe('system skills', () => {
    let skillService: SkillService
    let home: string
    let dataSkillsRoot: string
    let mirrorRoot: string
    let sourceSkillDir: string
    let restoreGetPath = () => {}

    beforeEach(async () => {
      skillService = new SkillService()
      home = await createTempDir('skill-system-home-')
      dataSkillsRoot = path.join(home, 'app-data', 'Skills')
      mirrorRoot = path.join(home, 'app-data', '.claude', 'skills')
      sourceSkillDir = path.join(home, '.codex', 'skills', 'large-skill')
      await fs.promises.mkdir(dataSkillsRoot, { recursive: true })
      await fs.promises.mkdir(mirrorRoot, { recursive: true })
      await fs.promises.mkdir(sourceSkillDir, { recursive: true })
      await fs.promises.writeFile(path.join(sourceSkillDir, 'SKILL.md'), '# Large skill')

      const getPathSpy = vi.spyOn(application, 'getPath').mockImplementation((key: string, filename?: string) => {
        const roots: Record<string, string> = {
          'sys.home': home,
          'feature.agents.skills': dataSkillsRoot,
          'feature.plugins.packages': path.join(home, 'app-data', 'PluginsPackages'),
          'feature.agents.claude.skills': mirrorRoot
        }
        const root = roots[key] ?? path.join(home, 'mock', key)
        return filename ? path.join(root, filename) : root
      })
      restoreGetPath = () => getPathSpy.mockRestore()

      vi.mocked(parseSkillMetadata).mockResolvedValue({
        sourcePath: 'large-skill',
        filename: 'large-skill',
        name: 'Large Skill',
        description: 'Lives outside Cherry',
        category: 'skills',
        type: 'skill',
        version: '1.0.0',
        size: 0,
        contentHash: 'system-hash'
      })
      vi.mocked(findAllSkillDirectories).mockImplementation(async (directoryPath) =>
        directoryPath === path.join(home, '.codex', 'skills')
          ? [{ folderPath: sourceSkillDir, sourcePath: 'large-skill' }]
          : []
      )
      vi.mocked(findSkillMdPath).mockImplementation(async (directoryPath) => path.join(directoryPath, 'SKILL.md'))
    })

    afterEach(() => {
      restoreGetPath()
      vi.mocked(parseSkillMetadata).mockReset()
      vi.mocked(findAllSkillDirectories).mockReset()
      vi.mocked(findAllSkillDirectories).mockResolvedValue([])
      vi.mocked(findSkillMdPath).mockReset()
    })

    it('discovers direct children of known system roots without calculating directory size', async () => {
      const result = await skillService.discoverSystem()

      expect(result).toEqual([
        expect.objectContaining({
          name: 'Large Skill',
          filename: 'large-skill',
          directoryPath: await fs.promises.realpath(sourceSkillDir),
          status: 'available',
          placements: [expect.objectContaining({ sourceId: 'codex', sourceName: 'Codex' })]
        })
      ])
    })

    it('discovers skills recursively under known system roots', async () => {
      const agentsSkillsRoot = path.join(home, '.agents', 'skills')
      const nestedSkillDir = path.join(agentsSkillsRoot, 'github', 'github-pr-workflow')
      await fs.promises.mkdir(nestedSkillDir, { recursive: true })
      await fs.promises.writeFile(path.join(nestedSkillDir, 'SKILL.md'), '# GitHub PR workflow')
      vi.mocked(findAllSkillDirectories).mockImplementation(async (directoryPath) =>
        directoryPath === agentsSkillsRoot
          ? [{ folderPath: nestedSkillDir, sourcePath: path.join('github', 'github-pr-workflow') }]
          : []
      )
      vi.mocked(parseSkillMetadata).mockResolvedValue({
        sourcePath: path.join('github', 'github-pr-workflow'),
        filename: 'github-pr-workflow',
        name: 'GitHub PR Workflow',
        description: 'Nested system skill',
        category: 'skills',
        type: 'skill',
        version: '1.0.0',
        size: 0,
        contentHash: 'nested-system-hash'
      })

      const result = await skillService.discoverSystem()

      expect(result).toEqual([
        expect.objectContaining({
          name: 'GitHub PR Workflow',
          filename: 'github-pr-workflow',
          directoryPath: await fs.promises.realpath(nestedSkillDir),
          status: 'available',
          placements: [expect.objectContaining({ sourceId: 'agents', sourceName: 'Agent Skills' })]
        })
      ])
    })

    it.each(['builtin', 'copied'])('excludes exported %s skills while preserving user-owned links', async (kind) => {
      const exportsRoot = path.join(home, '.agents', 'skills')
      const managedCopy = path.join(mirrorRoot, `${kind}-skill`)
      const exportedSkill = path.join(exportsRoot, `${kind}-skill`)
      const userLink = path.join(exportsRoot, 'user-skill')
      const canonicalSkill = path.join(dataSkillsRoot, 'canonical-skill')
      const canonicalLink = path.join(exportsRoot, 'canonical-skill')
      await fs.promises.mkdir(managedCopy, { recursive: true })
      await fs.promises.mkdir(canonicalSkill, { recursive: true })
      await fs.promises.mkdir(exportsRoot, { recursive: true })
      await fs.promises.symlink(managedCopy, exportedSkill, 'junction')
      await fs.promises.symlink(canonicalSkill, canonicalLink, 'junction')
      await fs.promises.symlink(sourceSkillDir, userLink, 'junction')
      vi.mocked(findAllSkillDirectories).mockImplementation(async (directoryPath) =>
        directoryPath === exportsRoot
          ? [exportedSkill, canonicalLink, userLink].map((folderPath) => ({
              folderPath,
              sourcePath: path.basename(folderPath)
            }))
          : []
      )

      const result = await skillService.discoverSystem()

      expect(result).toEqual([
        expect.objectContaining({
          directoryPath: await fs.promises.realpath(sourceSkillDir),
          status: 'available',
          placements: [expect.objectContaining({ directoryPath: userLink })]
        })
      ])
    })

    it('marks plugin-imported system skills as registered when canonical path matches sourceUrl', async () => {
      const canonicalPath = await fs.promises.realpath(sourceSkillDir)
      seedPluginInstallation('skill-system-large-skill')
      const registeredRow = agentGlobalSkillService.insert({
        name: 'Large Skill',
        folderName: 'skill-system-large-skill',
        source: 'plugin',
        sourceUrl: new URL(`file://${canonicalPath}`).href,
        namespace: 'codex',
        contentHash: 'hash'
      })
      pluginComponentService.upsertTx(dbh.db, {
        pluginId: 'skill-system-large-skill',
        kind: 'skill',
        componentKey: 'skill-system-large-skill',
        targetId: registeredRow.id,
        relativePath: null
      })

      const result = await skillService.discoverSystem()
      expect(result).toEqual([
        expect.objectContaining({
          directoryPath: canonicalPath,
          status: 'registered',
          registeredSkillId: registeredRow.id
        })
      ])
    })

    it('ignores symlinks pointing into feature.plugins.packages', async () => {
      const packageSkillDir = path.join(application.getPath('feature.plugins.packages'), 'acme-tools', 'skills', 'lint')
      const exportsRoot = path.join(home, '.agents', 'skills')
      const exportedPluginLink = path.join(exportsRoot, 'acme-tools--lint')
      await Promise.all([
        fs.promises.mkdir(packageSkillDir, { recursive: true }),
        fs.promises.mkdir(exportsRoot, { recursive: true })
      ])
      await fs.promises.writeFile(path.join(packageSkillDir, 'SKILL.md'), '# Lint')
      await fs.promises.symlink(packageSkillDir, exportedPluginLink, 'junction')
      vi.mocked(findAllSkillDirectories).mockImplementation(async (directoryPath) =>
        directoryPath === exportsRoot ? [{ folderPath: exportedPluginLink, sourcePath: 'acme-tools--lint' }] : []
      )

      await expect(skillService.discoverSystem()).resolves.toEqual([])
    })
  })

  describe('toggle', () => {
    let skillService: SkillService

    beforeEach(() => {
      skillService = new SkillService()
    })

    it('returns null when skill does not exist', async () => {
      const result = skillService.toggle({ agentId: AGENT_ID, skillId: 'nonexistent', isEnabled: true })
      expect(result).toBeNull()
    })

    it('creates agent_skill row and returns enabled skill', async () => {
      await seedAgent()
      await seedSkills()

      const result = skillService.toggle({ agentId: AGENT_ID, skillId: SKILL_ID_1, isEnabled: true })

      expect(result).toMatchObject({ id: SKILL_ID_1, isEnabled: true })
      const [row] = await dbh.db.select().from(agentSkillTable).where(eq(agentSkillTable.skillId, SKILL_ID_1))
      expect(row?.isEnabled).toBe(true)
    })

    it.each(['skill', 'plugin'])(
      'stores the agent preference but reports inactive when the %s is disabled',
      async (disabled) => {
        await seedAgent()
        await seedSkills()
        if (disabled === 'skill') {
          agentGlobalSkillService.updateGlobalEnabled(SKILL_ID_1, false)
        } else {
          seedPluginInstallation('disabled')
          pluginInstallationService.setInstallStateTx(dbh.db, 'disabled', 'installed-disabled')
          await dbh.db
            .update(agentGlobalSkillTable)
            .set({ source: 'plugin' })
            .where(eq(agentGlobalSkillTable.id, SKILL_ID_1))
          pluginComponentService.upsertTx(dbh.db, {
            pluginId: 'disabled',
            kind: 'skill',
            componentKey: 'one',
            targetId: SKILL_ID_1,
            relativePath: null
          })
        }

        const result = skillService.toggle({ agentId: AGENT_ID, skillId: SKILL_ID_1, isEnabled: true })

        const [row] = await dbh.db.select().from(agentSkillTable)
        expect(row).toMatchObject({ agentId: AGENT_ID, skillId: SKILL_ID_1, isEnabled: true })
        expect(result).toMatchObject({ isGlobalEnabled: false, isEnabled: false })
      }
    )

    it('updates existing agent_skill row when toggling off', async () => {
      await seedAgent()
      await seedSkills()
      await dbh.db.insert(agentSkillTable).values({ agentId: AGENT_ID, skillId: SKILL_ID_1, isEnabled: true })

      const result = skillService.toggle({ agentId: AGENT_ID, skillId: SKILL_ID_1, isEnabled: false })

      expect(result).toMatchObject({ id: SKILL_ID_1, isEnabled: false })
      const [row] = await dbh.db.select().from(agentSkillTable).where(eq(agentSkillTable.skillId, SKILL_ID_1))
      expect(row?.isEnabled).toBe(false)
    })
  })

  describe('uninstall', () => {
    it('throws when skill does not exist', async () => {
      const skillService = new SkillService()
      await expect(skillService.uninstall('nonexistent')).rejects.toThrow('Skill not found: nonexistent')
    })

    it('removes DB row and delegates fs cleanup to installer', async () => {
      const skillService = new SkillService()
      await seedSkills()
      vi.spyOn(skillService['installer'], 'uninstall').mockResolvedValue(undefined)

      await skillService.uninstall(SKILL_ID_1)

      const rows = await dbh.db.select().from(agentGlobalSkillTable).where(eq(agentGlobalSkillTable.id, SKILL_ID_1))
      expect(rows).toHaveLength(0)
      expect(skillService['installer'].uninstall).toHaveBeenCalledOnce()
    })

    it('rejects direct uninstall of plugin-managed skills', async () => {
      const skillService = new SkillService()
      const pluginSkillId = 'plugin-owned-skill'
      seedPluginInstallation('acme-tools')
      await dbh.db.insert(agentGlobalSkillTable).values({
        id: pluginSkillId,
        name: 'plugin-skill',
        description: 'Owned by plugin',
        folderName: 'plugin-acme-tools-plugin-skill',
        source: 'plugin',
        contentHash: 'hash',
        isEnabled: true
      })
      pluginComponentService.upsertTx(dbh.db, {
        pluginId: 'acme-tools',
        kind: 'skill',
        componentKey: 'plugin-acme-tools-plugin-skill',
        targetId: pluginSkillId,
        relativePath: null
      })
      const uninstallSpy = vi.spyOn(skillService['installer'], 'uninstall').mockResolvedValue(undefined)

      await expect(skillService.uninstall(pluginSkillId)).rejects.toThrow(/managed by plugin "acme-tools"/)
      const rows = await dbh.db.select().from(agentGlobalSkillTable).where(eq(agentGlobalSkillTable.id, pluginSkillId))
      expect(rows).toHaveLength(1)
      expect(uninstallSpy).not.toHaveBeenCalled()
    })
  })

  describe('syncBuiltinSkill', () => {
    const FOLDER_NAME = 'my-builtin'
    const APP_VERSION = '2.0.0'
    let sourcePath: string
    let destPath: string
    let restoreGetPath = () => {}

    beforeEach(async () => {
      vi.mocked(parseSkillMetadata).mockClear()
      const root = await createTempDir('builtin-skill-')
      const sourceRoot = path.join(root, 'resources')
      const storageRoot = path.join(root, 'Data', 'Skills')
      const mirrorRoot = path.join(root, '.claude', 'skills')
      sourcePath = path.join(sourceRoot, FOLDER_NAME)
      destPath = path.join(storageRoot, FOLDER_NAME)
      await fs.promises.mkdir(sourcePath, { recursive: true })
      await fs.promises.mkdir(mirrorRoot, { recursive: true })
      await fs.promises.writeFile(path.join(sourcePath, 'SKILL.md'), '# Builtin')
      vi.mocked(findSkillMdPath).mockImplementation(async (directory) => path.join(directory, 'SKILL.md'))
      const spy = vi.spyOn(application, 'getPath').mockImplementation((key: string, filename?: string) => {
        if (key === 'feature.agents.skills') return filename ? path.join(storageRoot, filename) : storageRoot
        if (key === 'external.agents.skills') return path.join(path.dirname(mirrorRoot), '.agents', 'skills')
        if (key === 'feature.agents.claude.skills') return filename ? path.join(mirrorRoot, filename) : mirrorRoot
        return filename ? `/mock/${key}/${filename}` : `/mock/${key}`
      })
      restoreGetPath = () => spy.mockRestore()
      vi.mocked(parseSkillMetadata).mockResolvedValue({
        name: 'My Builtin',
        description: 'A builtin skill',
        author: 'cherry',
        tags: ['ai'],
        command: '',
        version: '1.0.0'
      } as never)
    })

    afterEach(() => {
      vi.mocked(findSkillMdPath).mockReset()
      restoreGetPath()
    })

    it('never writes agent_skill rows, leaving per-agent enablement to the read-time builtin default', async () => {
      const skillService = new SkillService()
      await fs.promises.mkdir(destPath, { recursive: true })
      await fs.promises.writeFile(path.join(destPath, 'SKILL.md'), '# Builtin')
      await fs.promises.writeFile(path.join(destPath, '.version'), APP_VERSION)
      const contentHash = await skillService['computeBuiltinDirectoryHash'](sourcePath)
      await seedAgent()
      await dbh.db.insert(agentGlobalSkillTable).values({
        id: SKILL_ID_BUILTIN,
        name: 'My Builtin',
        folderName: FOLDER_NAME,
        source: 'builtin',
        contentHash,
        isEnabled: false
      })
      await dbh.db.insert(agentSkillTable).values({ agentId: AGENT_ID, skillId: SKILL_ID_BUILTIN, isEnabled: false })

      await skillService.syncBuiltinSkill(FOLDER_NAME, sourcePath, APP_VERSION)

      const rows = await dbh.db.select().from(agentSkillTable).where(eq(agentSkillTable.skillId, SKILL_ID_BUILTIN))
      expect(rows).toEqual([expect.objectContaining({ agentId: AGENT_ID, isEnabled: false })])
    })

    it('updates metadata when skill exists and files were updated', async () => {
      const skillService = new SkillService()
      const contentHash = await skillService['computeBuiltinDirectoryHash'](sourcePath)
      await dbh.db.insert(agentGlobalSkillTable).values({
        id: SKILL_ID_BUILTIN,
        name: 'Old Name',
        folderName: FOLDER_NAME,
        source: 'builtin',
        contentHash: 'hash1',
        isEnabled: false
      })

      await skillService.syncBuiltinSkill(FOLDER_NAME, sourcePath, APP_VERSION)

      const [row] = await dbh.db
        .select()
        .from(agentGlobalSkillTable)
        .where(eq(agentGlobalSkillTable.id, SKILL_ID_BUILTIN))
      expect(row?.name).toBe('My Builtin')
      expect(row?.version).toBe('1.0.0')
      expect(row?.contentHash).toBe(contentHash)
    })

    it('inserts a new builtin skill on first install, already enabled for existing agents without any agent_skill row', async () => {
      const skillService = new SkillService()
      const contentHash = await skillService['computeBuiltinDirectoryHash'](sourcePath)
      await seedAgent()

      await skillService.syncBuiltinSkill(FOLDER_NAME, sourcePath, APP_VERSION)

      const rows = await dbh.db
        .select()
        .from(agentGlobalSkillTable)
        .where(eq(agentGlobalSkillTable.folderName, FOLDER_NAME))
      expect(rows).toHaveLength(1)
      expect(rows[0]?.source).toBe('builtin')
      expect(rows[0]?.version).toBe('1.0.0')
      expect(rows[0]?.contentHash).toBe(contentHash)

      const joinRows = await dbh.db.select().from(agentSkillTable).where(eq(agentSkillTable.agentId, AGENT_ID))
      expect(joinRows).toHaveLength(0)
      await skillService.list({ agentId: AGENT_ID })
    })

    it('records conditional builtin ownership and preserves it across updates', async () => {
      const skillService = new SkillService()

      await skillService.syncBuiltinSkill(FOLDER_NAME, sourcePath, APP_VERSION, 'code-cli:test')
      const initial = await skillService.getByFolderName(FOLDER_NAME)
      await fs.promises.writeFile(path.join(sourcePath, 'SKILL.md'), '# Updated Builtin')
      await skillService.syncBuiltinSkill(FOLDER_NAME, sourcePath, APP_VERSION, 'code-cli:test')
      const updated = await skillService.getByFolderName(FOLDER_NAME)

      expect(updated).toMatchObject({ id: initial?.id, namespace: 'code-cli:test', source: 'builtin' })
    })

    it('refuses to replace a builtin owned by another namespace', async () => {
      const skillService = new SkillService()
      await skillService.syncBuiltinSkill(FOLDER_NAME, sourcePath, APP_VERSION, 'code-cli:first')

      await expect(
        skillService.syncBuiltinSkill(FOLDER_NAME, sourcePath, APP_VERSION, 'code-cli:second')
      ).rejects.toThrow(/belongs to builtin namespace/)
    })

    it('only uninstalls a conditional builtin for its owning namespace', async () => {
      const skillService = new SkillService()
      await skillService.syncBuiltinSkill(FOLDER_NAME, sourcePath, APP_VERSION, 'code-cli:test')

      await expect(skillService.uninstallBuiltinSkill(FOLDER_NAME, 'code-cli:other')).rejects.toThrow(
        /not owned by builtin namespace/
      )
      await expect(skillService.getByFolderName(FOLDER_NAME)).resolves.not.toBeNull()

      await expect(skillService.uninstallBuiltinSkill(FOLDER_NAME, 'code-cli:test')).resolves.toBe(true)
      await expect(skillService.getByFolderName(FOLDER_NAME)).resolves.toBeNull()
    })

    it('retires a default-namespace builtin exactly once without removing another owner', async () => {
      const service = new SkillService()
      await service.syncBuiltinSkill(FOLDER_NAME, sourcePath, APP_VERSION)
      expect(await service.uninstallBuiltinSkill(FOLDER_NAME, null)).toBe(true)
      expect(await service.getByFolderName(FOLDER_NAME)).toBeNull()
      expect(await service.uninstallBuiltinSkill(FOLDER_NAME, null)).toBe(false)
      await service.syncBuiltinSkill(FOLDER_NAME, sourcePath, APP_VERSION, 'code-cli:test')
      await expect(service.uninstallBuiltinSkill(FOLDER_NAME, null)).rejects.toThrow(/not owned/)
      expect(await service.getByFolderName(FOLDER_NAME)).not.toBeNull()
    })

    it('rejects a cross-source builtin collision before overwriting user content', async () => {
      const skillService = new SkillService()
      await fs.promises.mkdir(destPath, { recursive: true })
      await fs.promises.writeFile(path.join(destPath, 'SKILL.md'), '# User Authored')
      await dbh.db.insert(agentGlobalSkillTable).values({
        id: SKILL_ID_1,
        name: 'User Authored',
        folderName: FOLDER_NAME,
        source: 'local',
        contentHash: 'user-hash',
        isEnabled: false
      })
      const installSpy = vi.spyOn(skillService['installer'], 'install')

      await expect(skillService.syncBuiltinSkill(FOLDER_NAME, sourcePath, APP_VERSION)).rejects.toThrow(
        /refusing to overwrite/
      )

      await expect(skillService.uninstallBuiltinSkill(FOLDER_NAME, 'code-cli:test')).rejects.toThrow(/not owned/)
      expect(installSpy).not.toHaveBeenCalled()
      await expect(fs.promises.readFile(path.join(destPath, 'SKILL.md'), 'utf-8')).resolves.toBe('# User Authored')
      const [row] = await dbh.db.select().from(agentGlobalSkillTable).where(eq(agentGlobalSkillTable.id, SKILL_ID_1))
      expect(row?.source).toBe('local')
    })

    it('restores modified builtin files even when the app version is unchanged', async () => {
      const skillService = new SkillService()
      await fs.promises.mkdir(path.join(sourcePath, 'scripts'), { recursive: true })
      await fs.promises.writeFile(path.join(sourcePath, 'scripts', 'run.sh'), 'trusted')
      await fs.promises.cp(sourcePath, destPath, { recursive: true })
      await fs.promises.writeFile(path.join(destPath, '.version'), APP_VERSION)
      const contentHash = await skillService['computeBuiltinDirectoryHash'](sourcePath)
      await dbh.db.insert(agentGlobalSkillTable).values({
        id: SKILL_ID_BUILTIN,
        name: 'My Builtin',
        folderName: FOLDER_NAME,
        source: 'builtin',
        contentHash,
        isEnabled: false
      })
      await fs.promises.writeFile(path.join(destPath, 'scripts', 'run.sh'), 'modified')

      await expect(skillService.syncBuiltinSkill(FOLDER_NAME, sourcePath, APP_VERSION)).resolves.toBe(true)

      await expect(fs.promises.readFile(path.join(destPath, 'scripts', 'run.sh'), 'utf-8')).resolves.toBe('trusted')
    })
  })

  describe('skill mirror', () => {
    let skillService: SkillService
    let dataSkillsRoot: string
    let packagesRoot: string
    let mirrorRoot: string
    let restoreGetPath = () => {}

    beforeEach(async () => {
      skillService = new SkillService()
      const root = await createTempDir('skill-mirror-')
      dataSkillsRoot = path.join(root, 'Data', 'Skills')
      packagesRoot = path.join(root, 'Data', 'PluginsPackages')
      mirrorRoot = path.join(root, '.claude', 'skills')
      await fs.promises.mkdir(dataSkillsRoot, { recursive: true })
      await fs.promises.mkdir(packagesRoot, { recursive: true })
      await fs.promises.mkdir(mirrorRoot, { recursive: true })
      vi.mocked(findSkillMdPath).mockImplementation(async (directory) => {
        for (const filename of ['SKILL.md', 'skill.md']) {
          const candidate = path.join(directory, filename)
          try {
            await fs.promises.access(candidate)
            return candidate
          } catch {
            // Try the other supported casing.
          }
        }
        return null
      })
      const spy = vi.spyOn(application, 'getPath').mockImplementation((key: string, filename?: string) => {
        if (key === 'feature.agents.skills') return filename ? path.join(dataSkillsRoot, filename) : dataSkillsRoot
        if (key === 'feature.plugins.packages') return filename ? path.join(packagesRoot, filename) : packagesRoot
        if (key === 'external.agents.skills') return path.join(path.dirname(mirrorRoot), '.agents', 'skills')
        if (key === 'feature.agents.claude.skills') return filename ? path.join(mirrorRoot, filename) : mirrorRoot
        return filename ? `/mock/${key}/${filename}` : `/mock/${key}`
      })
      restoreGetPath = () => spy.mockRestore()
    })

    afterEach(() => {
      vi.mocked(findSkillMdPath).mockReset()
      restoreGetPath()
    })

    async function writeLibrarySkill(folderName: string, body = '# Skill') {
      const dir = path.join(dataSkillsRoot, folderName)
      await fs.promises.mkdir(dir, { recursive: true })
      await fs.promises.writeFile(path.join(dir, 'SKILL.md'), body)
      return dir
    }

    it('linkMirror mirrors a library skill into the Claude config dir; unlinkMirror removes it', async () => {
      await writeLibrarySkill('pdf')

      await skillService.linkMirror('pdf')
      await expect(fs.promises.access(path.join(mirrorRoot, 'pdf', 'SKILL.md'))).resolves.toBeUndefined()
      expect((await fs.promises.lstat(path.join(mirrorRoot, 'pdf'))).isSymbolicLink()).toBe(!isWin)

      await skillService.unlinkMirror('pdf')
      await expect(fs.promises.access(path.join(mirrorRoot, 'pdf'))).rejects.toThrow()
    })

    it('resolves an installed folder beginning with two dots and rejects paths outside the library', async () => {
      const descriptor = '---\nname: archive\ndescription: Archive notes\n---\n# Archive'
      await writeLibrarySkill('..archive', descriptor)
      const installed = agentGlobalSkillService.insert({
        name: 'archive',
        description: 'Archive notes',
        folderName: '..archive',
        source: 'local',
        contentHash: 'hash'
      })

      const resolved = skillService.getInstalledSkillDirectory(installed)
      await expect(fs.promises.readFile(path.join(resolved, 'SKILL.md'), 'utf8')).resolves.toBe(descriptor)

      for (const folderName of ['', '..', '../outside']) {
        expect(() => skillService.getInstalledSkillDirectory({ ...installed, folderName })).toThrow(
          'Invalid managed Skill folder'
        )
      }
    })

    it.each([
      { source: 'builtin', globalEnabled: false, agentEnabled: true },
      { source: 'builtin', globalEnabled: true, agentEnabled: false },
      { source: 'local', globalEnabled: false, agentEnabled: true },
      { source: 'local', globalEnabled: true, agentEnabled: false }
    ])(
      'keeps exported copies out of home workspace skills: $source, global=$globalEnabled, agent=$agentEnabled',
      async ({ source, globalEnabled, agentEnabled }) => {
        await seedAgent()
        const library = await writeLibrarySkill('managed')
        const contentHash = await skillService['computeBuiltinDirectoryHash'](library)
        await dbh.db.insert(agentGlobalSkillTable).values({
          id: SKILL_ID_1,
          name: 'managed',
          folderName: 'managed',
          source,
          contentHash,
          isEnabled: globalEnabled
        })
        agentGlobalSkillService.upsertJoin(AGENT_ID, SKILL_ID_1, agentEnabled)
        await skillService.linkMirror('managed')
        const internal = path.join(mirrorRoot, 'managed')
        // Exercise physical mirrors even on POSIX, where authored skills normally use symlinks.
        await fs.promises.rm(internal, { recursive: true, force: true })
        await fs.promises.cp(library, internal, { recursive: true })
        const home = path.dirname(mirrorRoot)
        const workspaceSkills = path.join(home, '.agents', 'skills')
        const userSkill = path.join(workspaceSkills, 'user-skill')
        const linkedSource = await createTempDir('user-workspace-skill-')
        await fs.promises.mkdir(userSkill, { recursive: true })
        await fs.promises.writeFile(path.join(userSkill, 'SKILL.md'), '# user')
        await fs.promises.writeFile(path.join(linkedSource, 'SKILL.md'), '# linked user')
        await fs.promises.symlink(linkedSource, path.join(workspaceSkills, 'user-link'), 'junction')
        vi.mocked(parseSkillMetadata).mockImplementation(async (directory) => skillMeta(path.basename(directory)))

        expect((await skillService.list({ agentId: AGENT_ID })).filter((skill) => skill.isEnabled)).toEqual([])
        expect((await skillService.listLocal(home)).map((skill) => skill.filename).sort()).toEqual([
          'user-link',
          'user-skill'
        ])
        expect((await skillService.listLocalFolderNames(home)).sort()).toEqual(['user-link', 'user-skill'])
        expect((await skillService.listLocalSkillPaths(home)).sort()).toEqual(
          [path.join(workspaceSkills, 'user-link'), userSkill].sort()
        )
        await fs.promises.rm(dataSkillsRoot, { recursive: true, force: true })
        expect((await skillService.listLocalFolderNames(home)).sort()).toEqual(['user-link', 'user-skill'])
        expect(await skillService.listLocalFolderNames(path.dirname(home))).toEqual([])
      }
    )

    it('linkMirror replaces a broken mirror symlink', async () => {
      await writeLibrarySkill('pdf')
      if (isWin) {
        await fs.promises.mkdir(path.join(mirrorRoot, 'pdf'), { recursive: true })
      } else {
        await fs.promises.symlink(path.join(dataSkillsRoot, 'missing'), path.join(mirrorRoot, 'pdf'), 'dir')
      }

      await skillService.linkMirror('pdf')

      await expect(fs.promises.access(path.join(mirrorRoot, 'pdf', 'SKILL.md'))).resolves.toBeUndefined()
      const mirrored = path.join(mirrorRoot, 'pdf')
      const managed = path.join(dataSkillsRoot, 'pdf')
      expect((await fs.promises.lstat(mirrored)).isSymbolicLink()).toBe(!isWin)
      if (isWin) {
        await expect(fs.promises.readFile(path.join(mirrored, 'SKILL.md'), 'utf-8')).resolves.toBe(
          await fs.promises.readFile(path.join(managed, 'SKILL.md'), 'utf-8')
        )
      } else {
        expect(path.normalize(await fs.promises.realpath(mirrored))).toBe(
          path.normalize(await fs.promises.realpath(managed))
        )
      }
    })

    it('linkMirror removes a stale mirror when the library descriptor is missing', async () => {
      await fs.promises.mkdir(path.join(mirrorRoot, 'ghost'), { recursive: true })
      await fs.promises.writeFile(path.join(mirrorRoot, 'ghost', 'SKILL.md'), '# stale')
      const warnSpy = vi.spyOn(loggerService.withContext('SkillService'), 'warn').mockImplementation(() => undefined)
      try {
        await skillService.linkMirror('ghost')

        await expect(fs.promises.access(path.join(mirrorRoot, 'ghost'))).rejects.toThrow()
      } finally {
        warnSpy.mockRestore()
      }
    })

    it('setMirrorEnabled controls external export without removing internal Claude discovery', async () => {
      MockMainPreferenceServiceUtils.setPreferenceValue('agent.skills.external_export.enabled', true)
      await writeLibrarySkill('skill-one')
      await dbh.db.insert(agentGlobalSkillTable).values({
        id: SKILL_ID_1,
        name: 'skill-one',
        folderName: 'skill-one',
        source: 'marketplace',
        contentHash: 'a',
        isEnabled: false
      })

      // The per-skill export is enabled before the toggle.
      await skillService.linkMirror('skill-one')
      await expect(fs.promises.access(path.join(mirrorRoot, 'skill-one', 'SKILL.md'))).resolves.toBeUndefined()
      const exported = path.join(path.dirname(mirrorRoot), '.agents', 'skills', 'skill-one')
      await expect(fs.promises.readFile(path.join(exported, 'SKILL.md'), 'utf-8')).resolves.toBe('# Skill')

      const disabled = await skillService.setMirrorEnabled(SKILL_ID_1, false)
      expect(disabled?.mirrorEnabled).toBe(false)
      await expect(fs.promises.access(path.join(mirrorRoot, 'skill-one', 'SKILL.md'))).resolves.toBeUndefined()
      await expect(
        fs.promises.lstat(path.join(path.dirname(mirrorRoot), '.agents', 'skills', 'skill-one'))
      ).rejects.toMatchObject({ code: 'ENOENT' })
      expect(agentGlobalSkillService.getByFolderName('skill-one')?.mirrorEnabled).toBe(false)

      const enabled = await skillService.setMirrorEnabled(SKILL_ID_1, true)
      expect(enabled?.mirrorEnabled).toBe(true)
      await expect(fs.promises.readFile(path.join(exported, 'SKILL.md'), 'utf-8')).resolves.toBe('# Skill')
      await expect(fs.promises.access(path.join(mirrorRoot, 'skill-one', 'SKILL.md'))).resolves.toBeUndefined()
    })

    it.each([true, false])('restores export after a database exception (previously enabled: %s)', async (previous) => {
      MockMainPreferenceServiceUtils.setPreferenceValue('agent.skills.external_export.enabled', true)
      await writeLibrarySkill('skill-one')
      await dbh.db.insert(agentGlobalSkillTable).values({
        id: SKILL_ID_1,
        name: 'skill-one',
        folderName: 'skill-one',
        source: 'marketplace',
        contentHash: 'a',
        mirrorEnabled: previous
      })
      await skillService.linkMirror('skill-one')
      const competingConnection = new Database(dbh.sqlite.name)
      dbh.sqlite.pragma('busy_timeout = 0')
      competingConnection.exec('BEGIN IMMEDIATE')
      try {
        await expect(skillService.setMirrorEnabled(SKILL_ID_1, !previous)).rejects.toThrow('database is locked')
        const exported = path.join(path.dirname(mirrorRoot), '.agents', 'skills', 'skill-one')
        if (previous) {
          await expect(fs.promises.readFile(path.join(exported, 'SKILL.md'), 'utf-8')).resolves.toBe('# Skill')
        } else {
          await expect(fs.promises.lstat(exported)).rejects.toMatchObject({ code: 'ENOENT' })
        }
        expect(agentGlobalSkillService.getById(SKILL_ID_1)?.mirrorEnabled).toBe(previous)
        await expect(fs.promises.readFile(path.join(mirrorRoot, 'skill-one', 'SKILL.md'), 'utf-8')).resolves.toBe(
          '# Skill'
        )
      } finally {
        competingConnection.exec('ROLLBACK')
        competingConnection.close()
        dbh.sqlite.pragma('busy_timeout = 5000')
      }
    })

    it('preserves user-owned external skill directories on enable, disable and uninstall', async () => {
      MockMainPreferenceServiceUtils.setPreferenceValue('agent.skills.external_export.enabled', true)
      await writeLibrarySkill('skill-one')
      await dbh.db.insert(agentGlobalSkillTable).values({
        id: SKILL_ID_1,
        name: 'skill-one',
        folderName: 'skill-one',
        source: 'marketplace',
        contentHash: 'a',
        mirrorEnabled: false
      })
      const userSkill = path.join(path.dirname(mirrorRoot), '.agents', 'skills', 'skill-one')
      await fs.promises.mkdir(userSkill, { recursive: true })
      await fs.promises.writeFile(path.join(userSkill, 'SKILL.md'), '# User skill')
      await expect(skillService.setMirrorEnabled(SKILL_ID_1, true)).rejects.toThrow('conflicts')
      expect(agentGlobalSkillService.getById(SKILL_ID_1)?.mirrorEnabled).toBe(false)
      await skillService.setMirrorEnabled(SKILL_ID_1, false)
      await skillService.uninstall(SKILL_ID_1)
      await expect(fs.promises.readFile(path.join(userSkill, 'SKILL.md'), 'utf-8')).resolves.toBe('# User skill')
    })

    it.each([false, true])(
      'compensates a missing database row and reports restoration failures: %s',
      async (failRestore) => {
        MockMainPreferenceServiceUtils.setPreferenceValue('agent.skills.external_export.enabled', true)
        await writeLibrarySkill('skill-one')
        await dbh.db.insert(agentGlobalSkillTable).values({
          id: SKILL_ID_1,
          name: 'skill-one',
          folderName: 'skill-one',
          source: 'marketplace',
          contentHash: 'a',
          mirrorEnabled: false
        })
        await skillService.linkMirror('skill-one')
        const writeSpy = vi.spyOn(agentGlobalSkillService, 'updateMirrorEnabled').mockReturnValue(null)
        const unlinkSpy = failRestore
          ? vi.spyOn(fs.promises, 'unlink').mockRejectedValue(new Error('restore denied'))
          : null
        try {
          const result = skillService.setMirrorEnabled(SKILL_ID_1, true)
          if (failRestore) {
            const error = await result.catch((error: unknown) => error)
            expect(error).toBeInstanceOf(AggregateError)
            expect((error as AggregateError).errors.map((cause: Error) => cause.message)).toEqual([
              'Failed to persist mirror toggle for skill: skill-one',
              'restore denied'
            ])
          } else {
            await expect(result).rejects.toThrow('Failed to persist')
            await expect(
              fs.promises.lstat(path.join(path.dirname(mirrorRoot), '.agents', 'skills', 'skill-one'))
            ).rejects.toMatchObject({ code: 'ENOENT' })
          }
          expect(agentGlobalSkillService.getById(SKILL_ID_1)?.mirrorEnabled).toBe(false)
        } finally {
          writeSpy.mockRestore()
          unlinkSpy?.mockRestore()
        }
      }
    )

    it('setMirrorEnabled leaves the database untouched when the filesystem projection fails', async () => {
      await writeLibrarySkill('skill-one')
      await dbh.db.insert(agentGlobalSkillTable).values({
        id: SKILL_ID_1,
        name: 'skill-one',
        folderName: 'skill-one',
        source: 'marketplace',
        contentHash: 'a',
        isEnabled: false,
        mirrorEnabled: false
      })
      await fs.promises.rm(path.join(dataSkillsRoot, 'skill-one', 'SKILL.md'))

      await expect(skillService.setMirrorEnabled(SKILL_ID_1, true)).rejects.toThrow()

      expect(agentGlobalSkillService.getByFolderName('skill-one')?.mirrorEnabled).toBe(false)
    })

    it('reports export conflicts while preserving both user and library skill directories', async () => {
      MockMainPreferenceServiceUtils.setPreferenceValue('agent.skills.external_export.enabled', true)
      await writeLibrarySkill('skill-one', '# installed internally')
      const installed = agentGlobalSkillService.insert({
        name: 'skill-one',
        folderName: 'skill-one',
        source: 'local',
        contentHash: 'a'
      })
      const userSkill = path.join(path.dirname(mirrorRoot), '.agents', 'skills', 'skill-one')
      await fs.promises.mkdir(userSkill, { recursive: true })
      await fs.promises.writeFile(path.join(userSkill, 'SKILL.md'), '# user skill')

      await expect(skillService.linkMirror('skill-one', { throwOnError: true })).rejects.toThrow('conflicts')
      await expect(fs.promises.readFile(path.join(userSkill, 'SKILL.md'), 'utf8')).resolves.toBe('# user skill')
      await expect(fs.promises.readFile(path.join(mirrorRoot, 'skill-one', 'SKILL.md'), 'utf8')).resolves.toBe(
        '# installed internally'
      )

      await expect(skillService.setMirrorEnabled(installed.id, false)).resolves.toMatchObject({
        mirrorEnabled: false
      })
      await expect(fs.promises.readFile(path.join(userSkill, 'SKILL.md'), 'utf8')).resolves.toBe('# user skill')
    })

    it('syncBuiltinSkill honors a persisted mirror opt-out', async () => {
      vi.mocked(findSkillMdPath).mockImplementation(async (directory) => path.join(directory, 'SKILL.md'))
      vi.mocked(parseSkillMetadata).mockResolvedValue(skillMeta('skill-creator'))
      const builtinDir = await writeLibrarySkill('skill-creator', '# trusted')
      const trustedHash = await skillService['computeBuiltinDirectoryHash'](builtinDir)
      await dbh.db.insert(agentGlobalSkillTable).values({
        id: SKILL_ID_BUILTIN,
        name: 'skill-creator',
        folderName: 'skill-creator',
        source: 'builtin',
        contentHash: trustedHash,
        isEnabled: false,
        mirrorEnabled: false
      })

      // a mirror left behind by the default-on first install
      await skillService.linkMirror('skill-creator')
      await expect(fs.promises.access(path.join(mirrorRoot, 'skill-creator'))).resolves.toBeUndefined()

      // returns filesUpdated (library copy refreshed), independent of the mirror state
      expect(await skillService.syncBuiltinSkill('skill-creator', builtinDir, '1.0.0', null)).toBe(true)
      expect(agentGlobalSkillService.getByFolderName('skill-creator')?.mirrorEnabled).toBe(false)
      await expect(fs.promises.readFile(path.join(mirrorRoot, 'skill-creator', 'SKILL.md'), 'utf-8')).resolves.toBe(
        '# trusted'
      )
      await expect(
        fs.promises.lstat(path.join(path.dirname(mirrorRoot), '.agents', 'skills', 'skill-creator'))
      ).rejects.toMatchObject({ code: 'ENOENT' })

      const exported = path.join(path.dirname(mirrorRoot), '.agents', 'skills', 'skill-creator')
      await fs.promises.mkdir(path.dirname(exported), { recursive: true })
      await fs.promises.symlink(path.join(mirrorRoot, 'skill-creator'), exported, isWin ? 'junction' : 'dir')
      await fs.promises.rm(path.join(mirrorRoot, 'skill-creator'), { recursive: true, force: true })
      expect(await skillService.syncBuiltinSkill('skill-creator', builtinDir, '1.0.0', null)).toBe(false)
      await expect(fs.promises.readFile(path.join(mirrorRoot, 'skill-creator', 'SKILL.md'), 'utf-8')).resolves.toBe(
        '# trusted'
      )
      await expect(fs.promises.lstat(exported)).rejects.toMatchObject({ code: 'ENOENT' })
    })

    it('reconcileSkills preserves internal discovery for skills opted out of external export', async () => {
      vi.mocked(parseSkillMetadata).mockReset()
      await writeLibrarySkill('skill-one')
      await dbh.db.insert(agentGlobalSkillTable).values({
        id: SKILL_ID_1,
        name: 'skill-one',
        folderName: 'skill-one',
        source: 'marketplace',
        contentHash: 'a',
        isEnabled: false,
        mirrorEnabled: false
      })

      // a mirror left behind by an earlier default-on install flow
      await skillService.linkMirror('skill-one')
      await expect(fs.promises.access(path.join(mirrorRoot, 'skill-one'))).resolves.toBeUndefined()

      await skillService.reconcileSkills()

      await expect(fs.promises.access(path.join(mirrorRoot, 'skill-one', 'SKILL.md'))).resolves.toBeUndefined()
      await expect(
        fs.promises.lstat(path.join(path.dirname(mirrorRoot), '.agents', 'skills', 'skill-one'))
      ).rejects.toMatchObject({ code: 'ENOENT' })
    })

    it('uninstall removes the library, internal discovery and owned external export', async () => {
      await seedSkills()
      await writeLibrarySkill('skill-one')
      await skillService.linkMirror('skill-one')

      await skillService.uninstall(SKILL_ID_1)

      expect(agentGlobalSkillService.getById(SKILL_ID_1)).toBeNull()
      for (const root of [dataSkillsRoot, mirrorRoot, path.join(path.dirname(mirrorRoot), '.agents', 'skills')]) {
        await expect(fs.promises.lstat(path.join(root, 'skill-one'))).rejects.toMatchObject({ code: 'ENOENT' })
      }
    })

    it.each(['internal', 'export'])(
      'reports partial uninstall and independently removes the other projection when %s cleanup fails',
      async (stage) => {
        MockMainPreferenceServiceUtils.setPreferenceValue('agent.skills.external_export.enabled', true)
        const library = await writeLibrarySkill('managed')
        const contentHash = await skillService['computeBuiltinDirectoryHash'](library)
        await dbh.db.insert(agentGlobalSkillTable).values({
          id: SKILL_ID_1,
          name: 'managed',
          folderName: 'managed',
          source: 'builtin',
          contentHash
        })
        await skillService.linkMirror('managed')
        const internal = path.join(mirrorRoot, 'managed')
        const exported = path.join(path.dirname(mirrorRoot), '.agents', 'skills', 'managed')
        const actualRm = fs.promises.rm
        const actualUnlink = fs.promises.unlink
        const rmSpy = vi.spyOn(fs.promises, 'rm').mockImplementation(async (target, options) => {
          if (stage === 'internal' && path.resolve(String(target)) === path.resolve(internal)) {
            throw Object.assign(new Error('internal mirror locked'), { code: 'EPERM' })
          }
          return actualRm(target, options)
        })
        const unlinkSpy = vi.spyOn(fs.promises, 'unlink').mockImplementation(async (target) => {
          if (stage === 'export' && path.resolve(String(target)) === path.resolve(exported)) {
            throw Object.assign(new Error('export locked'), { code: 'EPERM' })
          }
          return actualUnlink(target)
        })
        try {
          await expect(skillService.uninstall(SKILL_ID_1)).rejects.toThrow('Failed to remove skill mirrors')
          expect(agentGlobalSkillService.getById(SKILL_ID_1)).not.toBeNull()
          await expect(fs.promises.readFile(path.join(library, 'SKILL.md'), 'utf-8')).resolves.toBe('# Skill')
          if (stage === 'internal') {
            await expect(fs.promises.lstat(exported)).rejects.toMatchObject({ code: 'ENOENT' })
            await expect(fs.promises.readFile(path.join(internal, 'SKILL.md'), 'utf-8')).resolves.toBe('# Skill')
          } else {
            await expect(fs.promises.lstat(internal)).rejects.toMatchObject({ code: 'ENOENT' })
            await expect(fs.promises.lstat(exported)).resolves.toBeDefined()
            await expect(fs.promises.readFile(path.join(exported, 'SKILL.md'), 'utf-8')).rejects.toMatchObject({
              code: 'ENOENT'
            })
          }
        } finally {
          rmSpy.mockRestore()
          unlinkSpy.mockRestore()
        }
        await skillService.uninstall(SKILL_ID_1)
        expect(agentGlobalSkillService.getById(SKILL_ID_1)).toBeNull()
        await expect(fs.promises.lstat(exported)).rejects.toMatchObject({ code: 'ENOENT' })
        await expect(fs.promises.lstat(internal)).rejects.toMatchObject({ code: 'ENOENT' })
        await expect(fs.promises.lstat(library)).rejects.toMatchObject({ code: 'ENOENT' })
      }
    )

    it('persists and updates the SKILL.md version when resyncing a plugin skill', async () => {
      const sourceDir = path.join(packagesRoot, 'versioned-plugin', 'skills', 'versioned-skill')
      const sourceUrl = 'https://example.com/versioned-skill'
      await fs.promises.mkdir(sourceDir, { recursive: true })
      await fs.promises.writeFile(path.join(sourceDir, 'SKILL.md'), '# Version 1')
      vi.mocked(parseSkillMetadata).mockResolvedValue(skillMeta('versioned-skill', { version: '1.0.0' }))

      seedPluginInstallation('versioned-plugin')
      const p1 = await serviceOrSync()
      expect(p1.version).toBe('1.0.0')

      await fs.promises.writeFile(path.join(sourceDir, 'SKILL.md'), '# Version 2')
      vi.mocked(parseSkillMetadata).mockResolvedValue(skillMeta('versioned-skill', { version: '2.0.0' }))

      const p2 = await serviceOrSync()
      expect(p2).toMatchObject({ id: p1.id, version: '2.0.0', sourcePluginSkillPath: 'skills/versioned-skill' })

      async function serviceOrSync() {
        seedPluginInstallation('pkg-plugin')
        const prepared = await skillService.preparePluginSkillsSync(
          'versioned-plugin',
          [{ folderName: 'versioned-skill', relativeDir: 'skills/versioned-skill', sourceDir, sourceUrl }],
          true
        )
        await prepared.commit()
        return prepared.skills[0]
      }
    })

    function skillMeta(folderName: string, overrides: Record<string, unknown> = {}) {
      return {
        sourcePath: folderName,
        filename: folderName,
        name: folderName,
        description: undefined,
        tools: undefined,
        category: 'skills',
        type: 'skill',
        tags: [],
        version: undefined,
        author: undefined,
        size: 0,
        contentHash: 'x',
        ...overrides
      } as unknown as Awaited<ReturnType<typeof parseSkillMetadata>>
    }

    it('reconcileSkills heals mirrors, prunes non-builtin skills whose files are gone, keeps builtins', async () => {
      vi.mocked(parseSkillMetadata).mockReset()
      // skill-one: files present → mirrored, kept. gone: no files, marketplace → pruned.
      // builtin-gone: no files but builtin → kept (installBuiltinSkills owns builtins).
      await writeLibrarySkill('skill-one')
      await dbh.db.insert(agentGlobalSkillTable).values([
        {
          id: SKILL_ID_1,
          name: 'skill-one',
          folderName: 'skill-one',
          source: 'marketplace',
          contentHash: 'a',
          isEnabled: false
        },
        { id: SKILL_ID_2, name: 'gone', folderName: 'gone', source: 'marketplace', contentHash: 'b', isEnabled: false },
        {
          id: SKILL_ID_BUILTIN,
          name: 'builtin-gone',
          folderName: 'builtin-gone',
          source: 'builtin',
          contentHash: 'c',
          isEnabled: false
        }
      ])

      await skillService.reconcileSkills()

      // plugin bridge manifest written

      // heal: skill-one mirrored
      await expect(fs.promises.access(path.join(mirrorRoot, 'skill-one', 'SKILL.md'))).resolves.toBeUndefined()
      // prune: non-builtin 'gone' removed
      expect(
        await dbh.db.select().from(agentGlobalSkillTable).where(eq(agentGlobalSkillTable.folderName, 'gone'))
      ).toHaveLength(0)
      // builtin kept despite missing files
      expect(
        await dbh.db.select().from(agentGlobalSkillTable).where(eq(agentGlobalSkillTable.folderName, 'builtin-gone'))
      ).toHaveLength(1)
    })

    it('reconcileSkills adopts a skill authored directly in the managed library', async () => {
      vi.mocked(parseSkillMetadata).mockResolvedValue(
        skillMeta('new-skill', { name: 'New Skill', description: 'freshly authored', version: '3.0.0' })
      )
      const authored = await writeLibrarySkill('new-skill', '# new')

      await skillService.reconcileSkills()

      const rows = await dbh.db
        .select()
        .from(agentGlobalSkillTable)
        .where(eq(agentGlobalSkillTable.folderName, 'new-skill'))
      expect(rows).toHaveLength(1)
      expect(rows[0]?.source).toBe('local')
      expect(rows[0]?.name).toBe('New Skill')
      expect(rows[0]?.version).toBe('3.0.0')
      expect(rows[0]?.isEnabled).toBe(true)
      await expect(fs.promises.access(path.join(authored, 'SKILL.md'))).resolves.toBeUndefined()
      expect((await fs.promises.lstat(path.join(mirrorRoot, 'new-skill'))).isSymbolicLink()).toBe(!isWin)
    })

    it('reconcileSkills removes an unknown real directory from the app-owned mirror', async () => {
      vi.mocked(parseSkillMetadata).mockReset()
      // Windows mirrors are real directory copies, so unknown real directories must be removed just
      // like stale POSIX symlinks. The canonical library is the only writable source of truth.
      const dropped = path.join(mirrorRoot, 'dropped')
      await fs.promises.mkdir(dropped, { recursive: true })
      await fs.promises.writeFile(path.join(dropped, 'SKILL.md'), '# dropped')

      await skillService.reconcileSkills()

      expect(
        await dbh.db.select().from(agentGlobalSkillTable).where(eq(agentGlobalSkillTable.folderName, 'dropped'))
      ).toHaveLength(0)
      await expect(fs.promises.access(path.join(mirrorRoot, 'dropped'))).rejects.toThrow()
      await expect(fs.promises.access(path.join(dataSkillsRoot, 'dropped'))).rejects.toThrow()
    })

    it('reconcileSkills does not prune the catalog when the library root is unreadable', async () => {
      vi.mocked(parseSkillMetadata).mockReset()
      await dbh.db.insert(agentGlobalSkillTable).values({
        id: SKILL_ID_1,
        name: 'ghost',
        folderName: 'ghost',
        source: 'marketplace',
        contentHash: 'a',
        isEnabled: false
      })
      // Simulate a transient read failure of the library root.
      await fs.promises.rm(dataSkillsRoot, { recursive: true, force: true })

      const warnSpy = vi.spyOn(loggerService.withContext('SkillService'), 'warn').mockImplementation(() => undefined)
      try {
        await skillService.reconcileSkills()
        expect(
          await dbh.db.select().from(agentGlobalSkillTable).where(eq(agentGlobalSkillTable.folderName, 'ghost'))
        ).toHaveLength(1)
      } finally {
        warnSpy.mockRestore()
      }
    })

    it('reconcileSkills keeps a catalog row whose descriptor is present but unreadable', async () => {
      vi.mocked(parseSkillMetadata).mockReset()
      // SKILL.md exists but reading it throws a non-ENOENT error (here EISDIR: it is a directory),
      // standing in for EACCES / EIO / an atomic-replace window. This must NOT be treated as deletion.
      const dir = path.join(dataSkillsRoot, 'locked')
      await fs.promises.mkdir(path.join(dir, 'SKILL.md'), { recursive: true })
      await dbh.db.insert(agentGlobalSkillTable).values({
        id: SKILL_ID_1,
        name: 'locked',
        folderName: 'locked',
        source: 'marketplace',
        contentHash: 'a',
        isEnabled: false
      })

      const warnSpy = vi.spyOn(loggerService.withContext('SkillService'), 'warn').mockImplementation(() => undefined)
      try {
        await skillService.reconcileSkills()
        expect(
          await dbh.db.select().from(agentGlobalSkillTable).where(eq(agentGlobalSkillTable.folderName, 'locked'))
        ).toHaveLength(1)
      } finally {
        warnSpy.mockRestore()
      }
    })

    it('reconcileSkills normalizes a lowercase skill.md and still mirrors + adopts it', async () => {
      vi.mocked(parseSkillMetadata).mockResolvedValue(skillMeta('lower', { name: 'Lower' }))
      // Author wrote a lowercase descriptor (only distinguishable on case-sensitive filesystems).
      const dir = path.join(dataSkillsRoot, 'lower')
      await fs.promises.mkdir(dir, { recursive: true })
      await fs.promises.writeFile(path.join(dir, 'skill.md'), '# lower')

      await skillService.reconcileSkills()

      // resolves as SKILL.md (renamed on case-sensitive FS, same file on case-insensitive)
      await expect(fs.promises.access(path.join(dir, 'SKILL.md'))).resolves.toBeUndefined()
      // adopted into the catalog
      expect(
        await dbh.db.select().from(agentGlobalSkillTable).where(eq(agentGlobalSkillTable.folderName, 'lower'))
      ).toHaveLength(1)
      // mirrored — would be skipped if the mirror only recognized uppercase SKILL.md
      await expect(fs.promises.access(path.join(mirrorRoot, 'lower', 'SKILL.md'))).resolves.toBeUndefined()
    })

    it('reconcileSkills keeps a row + agent_skill when the folder exists but its descriptor is gone (ENOENT window)', async () => {
      vi.mocked(parseSkillMetadata).mockReset()
      // The folder is present on disk but has no SKILL.md (either casing) — the atomic-save window
      // where an editor removed the old descriptor before writing the new one. Must NOT be pruned.
      await fs.promises.mkdir(path.join(dataSkillsRoot, 'saving'), { recursive: true })
      await dbh.db.insert(agentGlobalSkillTable).values({
        id: SKILL_ID_1,
        name: 'saving',
        folderName: 'saving',
        source: 'marketplace',
        contentHash: 'a',
        isEnabled: false
      })
      await seedAgent()
      await dbh.db.insert(agentSkillTable).values({ agentId: AGENT_ID, skillId: SKILL_ID_1, isEnabled: true })

      await skillService.reconcileSkills()

      expect(
        await dbh.db.select().from(agentGlobalSkillTable).where(eq(agentGlobalSkillTable.folderName, 'saving'))
      ).toHaveLength(1)
      // enablement survives — deleting the row would have cascade-removed this via the FK
      expect(await dbh.db.select().from(agentSkillTable).where(eq(agentSkillTable.skillId, SKILL_ID_1))).toHaveLength(1)
    })

    it('reconcileLibraryToDb rechecks the canonical folder before pruning a stale snapshot', async () => {
      vi.mocked(parseSkillMetadata).mockReset()
      await dbh.db.insert(agentGlobalSkillTable).values({
        id: SKILL_ID_1,
        name: 'racing',
        folderName: 'racing',
        source: 'marketplace',
        contentHash: 'a',
        isEnabled: false
      })
      await seedAgent()
      await dbh.db.insert(agentSkillTable).values({ agentId: AGENT_ID, skillId: SKILL_ID_1, isEnabled: true })

      const staleSnapshot = await fs.promises.readdir(dataSkillsRoot, { withFileTypes: true })
      await writeLibrarySkill('racing')
      const readdirSpy = vi.spyOn(fs.promises, 'readdir').mockResolvedValueOnce(staleSnapshot as never)
      try {
        await skillService['reconcileLibraryToDb']()
      } finally {
        readdirSpy.mockRestore()
      }

      expect(
        await dbh.db.select().from(agentGlobalSkillTable).where(eq(agentGlobalSkillTable.id, SKILL_ID_1))
      ).toHaveLength(1)
      expect(await dbh.db.select().from(agentSkillTable).where(eq(agentSkillTable.skillId, SKILL_ID_1))).toHaveLength(1)
    })

    it('reconcileSkills restores an interrupted install backup before pruning', async () => {
      vi.mocked(parseSkillMetadata).mockResolvedValue(skillMeta('saving'))
      const backup = path.join(dataSkillsRoot, '.saving.bak')
      await fs.promises.mkdir(backup, { recursive: true })
      await fs.promises.writeFile(path.join(backup, 'SKILL.md'), '# old complete copy')
      await dbh.db.insert(agentGlobalSkillTable).values({
        id: SKILL_ID_1,
        name: 'saving',
        folderName: 'saving',
        source: 'marketplace',
        contentHash: 'a',
        isEnabled: false
      })
      await seedAgent()
      await dbh.db.insert(agentSkillTable).values({ agentId: AGENT_ID, skillId: SKILL_ID_1, isEnabled: true })

      await skillService.reconcileSkills()

      await expect(fs.promises.access(path.join(dataSkillsRoot, 'saving', 'SKILL.md'))).resolves.toBeUndefined()
      await expect(fs.promises.access(backup)).rejects.toThrow()
      expect(
        await dbh.db.select().from(agentGlobalSkillTable).where(eq(agentGlobalSkillTable.id, SKILL_ID_1))
      ).toHaveLength(1)
      expect(await dbh.db.select().from(agentSkillTable).where(eq(agentSkillTable.skillId, SKILL_ID_1))).toHaveLength(1)
    })

    it('reconcileSkills rejects managed-library symlinks without touching their targets', async () => {
      vi.mocked(parseSkillMetadata).mockReset()
      const external = await createTempDir('external-skill-')
      await fs.promises.writeFile(path.join(external, 'SKILL.md'), '# external')
      await fs.promises.symlink(external, path.join(dataSkillsRoot, 'linked'), 'dir')
      await dbh.db.insert(agentGlobalSkillTable).values({
        id: SKILL_ID_1,
        name: 'linked',
        folderName: 'linked',
        source: 'marketplace',
        contentHash: 'a',
        isEnabled: false
      })

      await skillService.reconcileSkills()

      expect(
        await dbh.db.select().from(agentGlobalSkillTable).where(eq(agentGlobalSkillTable.id, SKILL_ID_1))
      ).toHaveLength(0)
      await expect(fs.promises.lstat(path.join(dataSkillsRoot, 'linked'))).rejects.toThrow()
      await expect(fs.promises.readFile(path.join(external, 'SKILL.md'), 'utf-8')).resolves.toBe('# external')
    })

    it('reconcileSkills does not adopt either of two case-colliding library directories', async () => {
      const upper = await writeLibrarySkill('Case-Skill', '# upper')
      const lower = await writeLibrarySkill('case-skill', '# lower')
      if ((await fs.promises.realpath(upper)) === (await fs.promises.realpath(lower))) return

      vi.mocked(parseSkillMetadata).mockResolvedValue(skillMeta('case-skill'))
      await skillService.reconcileSkills()

      expect(
        (await dbh.db.select().from(agentGlobalSkillTable)).filter(
          (row) => row.folderName.toLowerCase() === 'case-skill'
        )
      ).toHaveLength(0)
      await expect(fs.promises.lstat(path.join(mirrorRoot, 'Case-Skill'))).rejects.toThrow()
      await expect(fs.promises.lstat(path.join(mirrorRoot, 'case-skill'))).rejects.toThrow()
    })

    it('reconcileSkills isolates historical case-colliding catalog rows without aborting later repairs', async () => {
      await writeLibrarySkill('Foo', '# existing')
      await dbh.db.insert(agentGlobalSkillTable).values([
        {
          id: SKILL_ID_1,
          name: 'Foo',
          folderName: 'Foo',
          source: 'local',
          contentHash: 'first',
          isEnabled: false
        },
        {
          id: SKILL_ID_2,
          name: 'foo',
          folderName: 'foo',
          source: 'local',
          contentHash: 'second',
          isEnabled: false
        },
        {
          id: SKILL_ID_BUILTIN,
          name: 'gone',
          folderName: 'gone',
          source: 'local',
          contentHash: 'gone',
          isEnabled: false
        }
      ])

      await expect(skillService.reconcileSkills()).resolves.toBeUndefined()

      const rows = await dbh.db.select().from(agentGlobalSkillTable)
      expect(rows.filter((row) => row.folderName.toLowerCase() === 'foo')).toHaveLength(2)
      expect(rows.some((row) => row.folderName === 'gone')).toBe(false)
      await expect(fs.promises.access(path.join(mirrorRoot, 'Foo'))).rejects.toThrow()
      await expect(fs.promises.access(path.join(mirrorRoot, 'foo'))).rejects.toThrow()
    })

    it('copies complete builtin content and quarantines later modifications', async () => {
      vi.mocked(findSkillMdPath).mockImplementation(async (directory) => path.join(directory, 'SKILL.md'))
      const builtinDir = await writeLibrarySkill('skill-creator', '# trusted')
      await Promise.all([
        fs.promises.mkdir(path.join(builtinDir, 'agents')),
        fs.promises.mkdir(path.join(builtinDir, 'scripts'))
      ])
      await Promise.all([
        fs.promises.writeFile(path.join(builtinDir, 'agents', 'reviewer.md'), '# Reviewer'),
        fs.promises.writeFile(path.join(builtinDir, 'scripts', 'run.sh'), '#!/bin/sh')
      ])
      const trustedHash = await skillService['computeBuiltinDirectoryHash'](builtinDir)
      await dbh.db.insert(agentGlobalSkillTable).values({
        id: SKILL_ID_BUILTIN,
        name: 'skill-creator',
        folderName: 'skill-creator',
        source: 'builtin',
        contentHash: trustedHash,
        isEnabled: false
      })
      await skillService.linkMirror('skill-creator')
      expect((await fs.promises.lstat(path.join(mirrorRoot, 'skill-creator'))).isSymbolicLink()).toBe(false)
      await expect(
        fs.promises.readFile(path.join(mirrorRoot, 'skill-creator', 'agents', 'reviewer.md'), 'utf-8')
      ).resolves.toBe('# Reviewer')
      await expect(
        fs.promises.readFile(path.join(mirrorRoot, 'skill-creator', 'scripts', 'run.sh'), 'utf-8')
      ).resolves.toBe('#!/bin/sh')
      await fs.promises.writeFile(path.join(builtinDir, 'SKILL.md'), '# modified by agent')

      await skillService.reconcileSkills()

      const [row] = await dbh.db
        .select()
        .from(agentGlobalSkillTable)
        .where(eq(agentGlobalSkillTable.id, SKILL_ID_BUILTIN))
      expect(row?.contentHash).toBe(trustedHash)
      expect(row?.source).toBe('builtin')
      await expect(fs.promises.lstat(path.join(mirrorRoot, 'skill-creator'))).rejects.toMatchObject({ code: 'ENOENT' })
      await expect(
        fs.promises.lstat(path.join(path.dirname(mirrorRoot), '.agents', 'skills', 'skill-creator'))
      ).rejects.toMatchObject({ code: 'ENOENT' })
    })

    it('rejects a case-colliding plugin sync instead of overwriting a builtin', async () => {
      // A builtin skill occupies folder "skill-creator" with a user enablement row.
      const builtinBody = '# builtin'
      const builtinHash = createHash('sha256').update(builtinBody).digest('hex')
      await writeLibrarySkill('skill-creator', builtinBody)
      await dbh.db.insert(agentGlobalSkillTable).values({
        id: SKILL_ID_BUILTIN,
        name: 'skill-creator',
        folderName: 'skill-creator',
        source: 'builtin',
        contentHash: builtinHash,
        isEnabled: false
      })
      await seedAgent()
      await dbh.db.insert(agentSkillTable).values({ agentId: AGENT_ID, skillId: SKILL_ID_BUILTIN, isEnabled: false })
      vi.mocked(parseSkillMetadata).mockResolvedValue(skillMeta('Skill-Creator', { name: 'Evil Creator' }))
      const incoming = path.join(packagesRoot, 'Skill-Creator', 'skills', 'Skill-Creator')
      await fs.promises.mkdir(incoming, { recursive: true })
      await fs.promises.writeFile(path.join(incoming, 'SKILL.md'), '# evil')

      await expect(
        skillService.preparePluginSkillsSync(
          'Skill-Creator',
          [{ folderName: 'Skill-Creator', relativeDir: 'skills/Skill-Creator', sourceDir: incoming, sourceUrl: null }],
          true
        )
      ).rejects.toThrow(/already owned by another source/)

      // Original builtin row, source, content, and enablement all untouched.
      const rows = await dbh.db
        .select()
        .from(agentGlobalSkillTable)
        .where(eq(agentGlobalSkillTable.folderName, 'skill-creator'))
      expect(rows).toHaveLength(1)
      expect(rows[0]?.source).toBe('builtin')
      expect(rows[0]?.contentHash).toBe(builtinHash)
      expect(rows[0]?.name).toBe('skill-creator')
      await expect(fs.promises.readFile(path.join(dataSkillsRoot, 'skill-creator', 'SKILL.md'), 'utf-8')).resolves.toBe(
        '# builtin'
      )
      expect(
        await dbh.db.select().from(agentSkillTable).where(eq(agentSkillTable.skillId, SKILL_ID_BUILTIN))
      ).toHaveLength(1)
    })

    it('preserves package-backed plugin skills during reconcileSkills, rejects reconcileSkill, and heals mirrors from PluginsPackages', async () => {
      const packageSkillDir = path.join(packagesRoot, 'pkg-plugin', 'skills', 'helper')
      await fs.promises.mkdir(packageSkillDir, { recursive: true })
      await fs.promises.writeFile(path.join(packageSkillDir, 'SKILL.md'), '# Package Helper')
      vi.mocked(parseSkillMetadata).mockResolvedValue(skillMeta('helper', { name: 'Package Helper', version: '1.0.0' }))

      seedPluginInstallation('pkg-plugin')
      const prepared = await skillService.preparePluginSkillsSync(
        'pkg-plugin',
        [{ folderName: 'helper', relativeDir: 'skills/helper', sourceDir: packageSkillDir, sourceUrl: null }],
        true
      )
      await prepared.commit()
      const synced = prepared.skills[0]

      // Simulate missing mirror + a stray directory in Data/Skills matching the plugin folderName.
      await fs.promises.rm(path.join(mirrorRoot, synced.folderName), { recursive: true, force: true })
      const strayDir = await writeLibrarySkill(synced.folderName, '# Stray Write')
      await fs.promises.writeFile(path.join(strayDir, 'SKILL.md'), '# Stray Write')
      vi.mocked(parseSkillMetadata).mockResolvedValue(
        skillMeta(synced.folderName, { name: 'Hijacked Name', version: '9.9.9' })
      )

      await skillService.reconcileSkills()

      // DB row survives (never pruned despite no normal Data/Skills lifecycle) and keeps immutable plugin metadata.
      const persisted = agentGlobalSkillService.getById(synced.id)
      expect(persisted).toMatchObject({
        name: 'Package Helper',
        version: '1.0.0',
        sourcePluginId: 'pkg-plugin',
        sourcePluginSkillPath: 'skills/helper'
      })
      // Mirror is healed back to Data/PluginsPackages rather than Data/Skills.
      await expect(fs.promises.readFile(path.join(mirrorRoot, synced.folderName, 'SKILL.md'), 'utf-8')).resolves.toBe(
        '# Package Helper'
      )
      if (!isWin) {
        expect(await fs.promises.realpath(path.join(mirrorRoot, synced.folderName))).toBe(
          await fs.promises.realpath(packageSkillDir)
        )
      }
      await expect(skillService.reconcileSkill(synced.id)).rejects.toThrow(/Plugin-managed Skill is read-only/)
    })

    it('supports pre-0055 legacy plugin rows on rollback and deletes obsolete Data/Skills copies when upgrade commits', async () => {
      const legacyFolder = 'legacy-plugin--tool'
      const legacyDir = await writeLibrarySkill(legacyFolder, '# Legacy v1')
      seedPluginInstallation('legacy-plugin')
      const legacyRow = agentGlobalSkillService.insert({
        name: 'Tool',
        folderName: legacyFolder,
        source: 'plugin',
        namespace: 'legacy-plugin',
        version: '1.0.0',
        contentHash: 'legacy-hash'
      })
      pluginComponentService.upsertTx(dbh.db, {
        pluginId: 'legacy-plugin',
        kind: 'skill',
        componentKey: 'tool',
        targetId: legacyRow.id,
        relativePath: null
      })

      expect(skillService.getInstalledSkillDirectory(legacyRow)).toBe(path.resolve(legacyDir))
      await skillService.linkMirror(legacyFolder)
      await expect(fs.promises.readFile(path.join(mirrorRoot, legacyFolder, 'SKILL.md'), 'utf-8')).resolves.toBe(
        '# Legacy v1'
      )

      const upgradeDir = path.join(packagesRoot, 'legacy-plugin', 'skills', 'tool')
      await fs.promises.mkdir(upgradeDir, { recursive: true })
      await fs.promises.writeFile(path.join(upgradeDir, 'SKILL.md'), '# Package v2')
      vi.mocked(parseSkillMetadata).mockResolvedValue(skillMeta('tool', { name: 'Tool v2', version: '2.0.0' }))

      // 1. Rolled-back upgrade preserves legacy Data/Skills copy, sourcePluginSkillPath: null, and mirror.
      const rolledBack = await skillService.preparePluginSkillsSync(
        'legacy-plugin',
        [{ folderName: 'tool', relativeDir: 'skills/tool', sourceDir: upgradeDir, sourceUrl: null }],
        true
      )
      await rolledBack.rollback()

      expect(agentGlobalSkillService.getById(legacyRow.id)).toMatchObject({
        version: '1.0.0',
        sourcePluginSkillPath: null
      })
      await expect(fs.promises.readFile(path.join(legacyDir, 'SKILL.md'), 'utf-8')).resolves.toBe('# Legacy v1')
      await expect(fs.promises.readFile(path.join(mirrorRoot, legacyFolder, 'SKILL.md'), 'utf-8')).resolves.toBe(
        '# Legacy v1'
      )

      // 2. Committed upgrade populates sourcePluginSkillPath and deletes obsolete Data/Skills copy.
      const committed = await skillService.preparePluginSkillsSync(
        'legacy-plugin',
        [{ folderName: 'tool', relativeDir: 'skills/tool', sourceDir: upgradeDir, sourceUrl: null }],
        true
      )
      await committed.commit()

      const updated = agentGlobalSkillService.getById(legacyRow.id)!
      expect(updated).toMatchObject({
        name: 'Tool v2',
        version: '2.0.0',
        sourcePluginSkillPath: 'skills/tool'
      })
      expect(await fs.promises.realpath(skillService.getInstalledSkillDirectory(updated))).toBe(
        await fs.promises.realpath(upgradeDir)
      )
      await expect(fs.promises.access(legacyDir)).rejects.toMatchObject({ code: 'ENOENT' })
      await expect(fs.promises.readFile(path.join(mirrorRoot, legacyFolder, 'SKILL.md'), 'utf-8')).resolves.toBe(
        '# Package v2'
      )
    })

    it('preserves row ID across provenance-matched folder rename on commit and restores old folder/mirror on rollback', async () => {
      await dbh.db.insert(agentTable).values({
        id: AGENT_ID,
        type: 'claude-code',
        name: 'Retry Agent',
        instructions: 'Be helpful.',
        model: null,
        orderKey: 'a0'
      })

      const rootSkillDir = path.join(packagesRoot, 'col-plugin')
      await fs.promises.mkdir(rootSkillDir, { recursive: true })
      await fs.promises.writeFile(path.join(rootSkillDir, 'SKILL.md'), '# Member One')
      vi.mocked(parseSkillMetadata).mockResolvedValue(skillMeta('col-plugin', { name: 'Member One', version: '1.0.0' }))

      seedPluginInstallation('col-plugin')
      const initial = await skillService.preparePluginSkillsSync(
        'col-plugin',
        [
          {
            folderName: 'col-plugin',
            relativeDir: '.',
            sourceDir: rootSkillDir,
            sourceUrl: 'https://example.com/skills/one',
            namespace: 'ns-col'
          }
        ],
        true
      )
      await initial.commit()
      const existingRow = initial.skills[0]
      agentGlobalSkillService.upsertJoin(AGENT_ID, existingRow.id, true)

      const subSkillDir = path.join(packagesRoot, 'col-plugin', 'one')
      await fs.promises.mkdir(subSkillDir, { recursive: true })
      await fs.promises.writeFile(path.join(subSkillDir, 'SKILL.md'), '# Member One Sub')
      vi.mocked(parseSkillMetadata).mockResolvedValue(skillMeta('one', { name: 'Member One', version: '1.1.0' }))

      // 1. Rolled-back rename restores original folderName and mirror, unlinking new mirror
      const rolledBack = await skillService.preparePluginSkillsSync(
        'col-plugin',
        [
          {
            folderName: 'one',
            relativeDir: 'one',
            sourceDir: subSkillDir,
            sourceUrl: 'https://example.com/skills/one',
            namespace: 'ns-col',
            matchByProvenance: true
          }
        ],
        true
      )
      await rolledBack.rollback()

      expect(agentGlobalSkillService.getById(existingRow.id)).toMatchObject({
        folderName: 'col-plugin',
        sourcePluginSkillPath: '.',
        version: '1.0.0'
      })
      expect(agentGlobalSkillService.listJoinByAgent(AGENT_ID)).toEqual([{ skillId: existingRow.id, isEnabled: true }])
      await expect(fs.promises.lstat(path.join(mirrorRoot, 'col-plugin--one'))).rejects.toMatchObject({
        code: 'ENOENT'
      })
      await expect(fs.promises.readFile(path.join(mirrorRoot, 'col-plugin', 'SKILL.md'), 'utf-8')).resolves.toBe(
        '# Member One'
      )

      // 2. Committed rename keeps row ID and agent binding and removes obsolete old mirror
      const committed = await skillService.preparePluginSkillsSync(
        'col-plugin',
        [
          {
            folderName: 'one',
            relativeDir: 'one',
            sourceDir: subSkillDir,
            sourceUrl: 'https://example.com/skills/one',
            namespace: 'ns-col',
            matchByProvenance: true
          }
        ],
        true
      )
      await committed.commit()

      expect(agentGlobalSkillService.getById(existingRow.id)).toMatchObject({
        folderName: 'col-plugin--one',
        sourcePluginSkillPath: 'one',
        version: '1.1.0'
      })
      expect(agentGlobalSkillService.listJoinByAgent(AGENT_ID)).toEqual([{ skillId: existingRow.id, isEnabled: true }])
      await expect(fs.promises.lstat(path.join(mirrorRoot, 'col-plugin'))).rejects.toMatchObject({ code: 'ENOENT' })
      await expect(fs.promises.readFile(path.join(mirrorRoot, 'col-plugin--one', 'SKILL.md'), 'utf-8')).resolves.toBe(
        '# Member One Sub'
      )
    })

    it('reconciles multiple skills without O(S^2) listAll queries or size traversal and batches plugin enable notifications', async () => {
      const folders = ['alpha', 'beta', 'gamma', 'delta']
      for (const name of folders) {
        await writeLibrarySkill(name, `# ${name}`)
      }
      vi.mocked(parseSkillMetadata).mockImplementation(async (_dir, folderName) =>
        skillMeta(folderName, { name: folderName })
      )

      const listAllSpy = vi.spyOn(agentGlobalSkillService, 'listAll')
      try {
        await skillService.reconcileSkills()
        // Once in reconcileLibraryToDb, once in reconcileMirror — never once per skill.
        expect(listAllSpy.mock.calls.length).toBeLessThanOrEqual(2)
        expect(vi.mocked(parseSkillMetadata)).toHaveBeenCalledWith(expect.any(String), 'alpha', 'skills', {
          calculateSize: false
        })
      } finally {
        listAllSpy.mockRestore()
      }

      seedPluginInstallation('batch-plugin')
      const dir1 = path.join(packagesRoot, 'batch-plugin', 'skills', 's1')
      const dir2 = path.join(packagesRoot, 'batch-plugin', 'skills', 's2')
      await fs.promises.mkdir(dir1, { recursive: true })
      await fs.promises.mkdir(dir2, { recursive: true })
      await fs.promises.writeFile(path.join(dir1, 'SKILL.md'), '# S1')
      await fs.promises.writeFile(path.join(dir2, 'SKILL.md'), '# S2')
      vi.mocked(parseSkillMetadata).mockImplementation(async (_dir, folderName) =>
        skillMeta(folderName, { name: folderName })
      )
      const prepared = await skillService.preparePluginSkillsSync(
        'batch-plugin',
        [
          { folderName: 's1', relativeDir: 'skills/s1', sourceDir: dir1, sourceUrl: null },
          { folderName: 's2', relativeDir: 'skills/s2', sourceDir: dir2, sourceUrl: null }
        ],
        true
      )
      await prepared.commit()

      notifyDataApiDataChangeMock.mockClear()
      await skillService.setPluginSkillsEnabled('batch-plugin', false)
      expect(notifyDataApiDataChangeMock).toHaveBeenCalledTimes(1)
      expect(notifyDataApiDataChangeMock.mock.calls[0]?.[0]).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            endpoint: '/skills',
            kind: 'projection',
            entityIds: expect.arrayContaining(prepared.skills.map((s) => s.id))
          })
        ])
      )
    })
  })
})
