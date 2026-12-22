import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { agentTable } from '@data/db/schemas/agent'
import { agentGlobalSkillTable } from '@data/db/schemas/agentGlobalSkill'
import { agentSkillTable } from '@data/db/schemas/agentSkill'
import { pluginTable } from '@data/db/schemas/plugin'
import { pluginComponentTable } from '@data/db/schemas/pluginComponent'
import { agentGlobalSkillService } from '@data/services/AgentGlobalSkillService'
import { SkillInstaller } from '@main/ai/skills/SkillInstaller'
import { skillService } from '@main/ai/skills/SkillService'
import { readByPath, writeIfUnchangedByPath } from '@main/services/file'
import { PathStaleVersionError } from '@main/utils/file'
import { skillErrorCodes } from '@shared/ipc/errors/skill'
import type { AbsoluteFilePath } from '@shared/types/file'

const fetchRemoteSkillMock = vi.hoisted(() => vi.fn())
const notifyDataApiDataChangeMock = vi.hoisted(() => vi.fn())

vi.mock('../skillRemoteSource', () => ({ fetchRemoteSkill: fetchRemoteSkillMock }))
vi.mock('@data/dataApiDataChange', () => ({ notifyDataApiDataChange: notifyDataApiDataChangeMock }))

import { applyLegacySkillRemoteUpdate, checkLegacySkillRemoteUpdate } from '../PluginSkillDistribution'

const SKILL_ID = '11111111-1111-4111-8111-111111111111'
const AGENT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const SOURCE_URL = 'https://skills.sh/owner/repo/writer'

describe('PluginSkillDistribution legacy remote updates', () => {
  const dbh = setupTestDatabase()
  const tempDirs: string[] = []
  const installer = new SkillInstaller()
  let root: string
  let skillsRoot: string
  let mirrorRoot: string
  let getPathSpy: { mockRestore: () => void }

  async function makeTempDir(prefix: string): Promise<string> {
    const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), prefix))
    tempDirs.push(directory)
    return directory
  }

  async function writeSkill(
    directory: string,
    options: { name?: string; version?: string; body?: string; supportingContent?: string } = {}
  ): Promise<void> {
    const name = options.name ?? path.basename(directory)
    const version = options.version ?? '1.0.0'
    await fs.promises.mkdir(path.join(directory, 'scripts'), { recursive: true })
    await fs.promises.writeFile(
      path.join(directory, 'SKILL.md'),
      `---\nname: ${name}\ndescription: ${name} description\nversion: ${version}\n---\n\n${options.body ?? '# Instructions'}\n`,
      'utf-8'
    )
    await fs.promises.writeFile(
      path.join(directory, 'scripts', 'run.sh'),
      options.supportingContent ?? 'echo original\n',
      'utf-8'
    )
  }

  async function seedSkill(
    id: string,
    folderName: string,
    options: {
      source?: string
      sourcePluginId?: string | null
      sourceUrl?: string | null
      contentHash?: string
      isEnabled?: boolean
      updatedAt?: number
    } = {}
  ): Promise<void> {
    const directory = path.join(skillsRoot, folderName)
    const contentHash = options.contentHash ?? (await installer.computeContentHash(directory))
    await dbh.db.insert(agentGlobalSkillTable).values({
      id,
      name: folderName,
      description: `${folderName} description`,
      folderName,
      source: options.source ?? 'marketplace',
      sourceUrl:
        options.sourceUrl === undefined ? (options.source === 'builtin' ? null : SOURCE_URL) : options.sourceUrl,
      version: '1.0.0',
      contentHash,
      isEnabled: options.isEnabled ?? true,
      updatedAt: options.updatedAt
    })
    if (options.sourcePluginId) {
      dbh.db
        .insert(pluginTable)
        .values({ id: options.sourcePluginId, source: 'local', enabled: true })
        .onConflictDoNothing()
        .run()
      dbh.db
        .insert(pluginComponentTable)
        .values({
          pluginId: options.sourcePluginId,
          kind: 'skill',
          componentKey: folderName,
          targetId: id,
          relativePath: null
        })
        .run()
    }
  }

  async function createFetchedSkill(version: string, supportingContent: string) {
    const tempDir = await makeTempDir('skill-remote-')
    const skillDir = path.join(tempDir, 'writer')
    await writeSkill(skillDir, { name: 'writer', version, supportingContent })
    return { tempDir, skillDir, sourceUrl: SOURCE_URL }
  }

  beforeEach(async () => {
    root = await makeTempDir('skill-remote-update-')
    skillsRoot = path.join(root, 'Data', 'Skills')
    mirrorRoot = path.join(root, 'Data', 'Agents', '.claude', 'skills')
    await Promise.all([
      fs.promises.mkdir(skillsRoot, { recursive: true }),
      fs.promises.mkdir(mirrorRoot, { recursive: true })
    ])
    getPathSpy = vi.spyOn(application, 'getPath').mockImplementation((key: string, filename?: string) => {
      const roots: Record<string, string> = {
        'feature.agents.skills': skillsRoot,
        'feature.agents.claude.skills': mirrorRoot,
        'feature.agents.skills.install.temp': path.join(root, 'temp')
      }
      const resolved = roots[key] ?? path.join(root, key)
      return filename ? path.join(resolved, filename) : resolved
    })
    fetchRemoteSkillMock.mockReset()
    notifyDataApiDataChangeMock.mockReset()
  })

  afterEach(async () => {
    getPathSpy.mockRestore()
    await Promise.all(
      tempDirs.splice(0).map((directory) => fs.promises.rm(directory, { recursive: true, force: true }))
    )
  })

  it('rejects legacy remote update checks and applies for plugin-owned skills', async () => {
    const skillDir = path.join(skillsRoot, 'plugin-writer')
    await writeSkill(skillDir)
    await seedSkill(SKILL_ID, 'plugin-writer', {
      source: 'plugin',
      sourcePluginId: 'skill-writer',
      sourceUrl: SOURCE_URL
    })

    await expect(checkLegacySkillRemoteUpdate(SKILL_ID)).resolves.toEqual({
      state: 'unsupported',
      reason: 'not_remote'
    })
    await expect(
      applyLegacySkillRemoteUpdate({ skillId: SKILL_ID, revision: 'unused', overwriteLocalChanges: false })
    ).rejects.toMatchObject({ code: skillErrorCodes.REMOTE_UNSUPPORTED })
    expect(fetchRemoteSkillMock).not.toHaveBeenCalled()
  })

  it('checks a dirty Skill, refuses implicit overwrite, then applies the confirmed remote version in place', async () => {
    const skillDir = path.join(skillsRoot, 'writer')
    await writeSkill(skillDir, { supportingContent: 'echo baseline\n' })
    await seedSkill(SKILL_ID, 'writer', { isEnabled: false })
    await dbh.db.insert(agentTable).values({
      id: AGENT_ID,
      type: 'claude-code',
      name: 'Agent',
      instructions: '',
      model: null,
      orderKey: 'a0'
    })
    await dbh.db.insert(agentSkillTable).values({ agentId: AGENT_ID, skillId: SKILL_ID, isEnabled: true })
    await fs.promises.writeFile(path.join(skillDir, 'scripts', 'run.sh'), 'echo local\n', 'utf-8')
    const fetchedTempDirs: string[] = []
    fetchRemoteSkillMock.mockImplementation(async () => {
      const fetched = await createFetchedSkill('2.0.0', 'echo remote\n')
      fetchedTempDirs.push(fetched.tempDir)
      return fetched
    })

    const check = await checkLegacySkillRemoteUpdate(SKILL_ID)
    expect(check).toMatchObject({ state: 'available', localChanges: true, remoteVersion: '2.0.0' })
    if (check.state !== 'available') throw new Error('Expected an available update')

    await expect(
      applyLegacySkillRemoteUpdate({ skillId: SKILL_ID, revision: check.revision, overwriteLocalChanges: false })
    ).rejects.toMatchObject({ code: skillErrorCodes.REMOTE_LOCAL_CHANGES })
    await expect(fs.promises.readFile(path.join(skillDir, 'scripts', 'run.sh'), 'utf-8')).resolves.toBe('echo local\n')

    const updated = await applyLegacySkillRemoteUpdate({
      skillId: SKILL_ID,
      revision: check.revision,
      overwriteLocalChanges: true
    })
    expect(updated).toMatchObject({ id: SKILL_ID, version: '2.0.0', isGlobalEnabled: false })
    expect(dbh.db.select().from(agentSkillTable).get()).toMatchObject({
      agentId: AGENT_ID,
      skillId: SKILL_ID,
      isEnabled: true
    })
    await expect(fs.promises.readFile(path.join(skillDir, 'scripts', 'run.sh'), 'utf-8')).resolves.toBe('echo remote\n')
    const row = dbh.db.select().from(agentGlobalSkillTable).where(eq(agentGlobalSkillTable.id, SKILL_ID)).get()
    expect(row?.contentHash).toBe(await installer.computeContentHash(skillDir))
    for (const tempDir of fetchedTempDirs) {
      await expect(fs.promises.access(tempDir)).rejects.toThrow()
    }
  })

  it('leaves files and the installation baseline unchanged when remote publication fails', async () => {
    const skillDir = path.join(skillsRoot, 'writer')
    await writeSkill(skillDir, { supportingContent: 'echo baseline\n' })
    const contentHash = await installer.computeContentHash(skillDir)
    await seedSkill(SKILL_ID, 'writer')
    let fetchedTempDir = ''
    fetchRemoteSkillMock.mockImplementation(async () => {
      const fetched = await createFetchedSkill('2.0.0', 'echo remote\n')
      fetchedTempDir = fetched.tempDir
      return fetched
    })
    const check = await checkLegacySkillRemoteUpdate(SKILL_ID)
    if (check.state !== 'available') throw new Error('Expected an available update')
    const installSpy = vi
      .spyOn(SkillInstaller.prototype, 'prepareInstall')
      .mockRejectedValueOnce(new Error('publish failed'))

    try {
      await expect(
        applyLegacySkillRemoteUpdate({ skillId: SKILL_ID, revision: check.revision, overwriteLocalChanges: false })
      ).rejects.toThrow('publish failed')
    } finally {
      installSpy.mockRestore()
    }

    await expect(fs.promises.readFile(path.join(skillDir, 'scripts', 'run.sh'), 'utf-8')).resolves.toBe(
      'echo baseline\n'
    )
    const row = dbh.db.select().from(agentGlobalSkillTable).where(eq(agentGlobalSkillTable.id, SKILL_ID)).get()
    expect(row).toMatchObject({ version: '1.0.0', sourceUrl: SOURCE_URL, contentHash })
    await expect(fs.promises.access(fetchedTempDir)).rejects.toThrow()
  })

  it('restores files and metadata when mirror publication fails after replacement', async () => {
    const skillDir = path.join(skillsRoot, 'writer')
    await writeSkill(skillDir, { supportingContent: 'echo baseline\n' })
    const contentHash = await installer.computeContentHash(skillDir)
    await seedSkill(SKILL_ID, 'writer')
    fetchRemoteSkillMock.mockImplementation(() => createFetchedSkill('2.0.0', 'echo remote\n'))
    const check = await checkLegacySkillRemoteUpdate(SKILL_ID)
    if (check.state !== 'available') throw new Error('Expected an available update')
    const mirrorSpy = vi
      .spyOn(skillService, 'linkMirror')
      .mockRejectedValueOnce(new Error('mirror failed'))
      .mockResolvedValueOnce(false)

    try {
      await expect(
        applyLegacySkillRemoteUpdate({ skillId: SKILL_ID, revision: check.revision, overwriteLocalChanges: false })
      ).rejects.toThrow('mirror failed')
      expect(mirrorSpy).toHaveBeenCalledTimes(2)
    } finally {
      mirrorSpy.mockRestore()
    }

    await expect(fs.promises.readFile(path.join(skillDir, 'scripts', 'run.sh'), 'utf-8')).resolves.toBe(
      'echo baseline\n'
    )
    expect(agentGlobalSkillService.getById(SKILL_ID)).toMatchObject({
      version: '1.0.0',
      sourceUrl: SOURCE_URL,
      contentHash
    })
    expect(notifyDataApiDataChangeMock).not.toHaveBeenCalled()
  })

  it('serializes editor writes with remote replacement so the write fails stale instead of being lost', async () => {
    const skillDir = path.join(skillsRoot, 'writer')
    await writeSkill(skillDir, { supportingContent: 'echo baseline\n' })
    await seedSkill(SKILL_ID, 'writer')
    fetchRemoteSkillMock.mockImplementation(() => createFetchedSkill('2.0.0', 'echo remote\n'))
    const check = await checkLegacySkillRemoteUpdate(SKILL_ID)
    if (check.state !== 'available') throw new Error('Expected an available update')

    const target = path.join(skillDir, 'scripts', 'run.sh') as AbsoluteFilePath
    const snapshot = await readByPath(target, { encoding: 'binary' })
    const originalPrepare = skillService['installer'].prepareInstall.bind(skillService['installer'])
    let releasePrepare!: () => void
    let signalPrepareStarted!: () => void
    const prepareStarted = new Promise<void>((resolve) => (signalPrepareStarted = resolve))
    const prepareGate = new Promise<void>((resolve) => (releasePrepare = resolve))
    const prepareSpy = vi.spyOn(skillService['installer'], 'prepareInstall').mockImplementation(async (...args) => {
      signalPrepareStarted()
      await prepareGate
      return originalPrepare(...args)
    })

    const update = applyLegacySkillRemoteUpdate({
      skillId: SKILL_ID,
      revision: check.revision,
      overwriteLocalChanges: false
    })
    await prepareStarted

    let writeSettled = false
    const write = writeIfUnchangedByPath(
      target,
      new TextEncoder().encode('echo editor\n'),
      snapshot.version,
      snapshot.contentHash
    ).finally(() => (writeSettled = true))
    void write.catch(() => undefined)
    await Promise.resolve()
    expect(writeSettled).toBe(false)

    releasePrepare()
    try {
      await update
    } finally {
      prepareSpy.mockRestore()
    }
    await expect(write).rejects.toBeInstanceOf(PathStaleVersionError)
    await expect(fs.promises.readFile(target, 'utf-8')).resolves.toBe('echo remote\n')
  })

  it('rejects a stale checked revision before replacing the local folder', async () => {
    const skillDir = path.join(skillsRoot, 'writer')
    await writeSkill(skillDir, { supportingContent: 'echo baseline\n' })
    await seedSkill(SKILL_ID, 'writer')
    fetchRemoteSkillMock.mockImplementation(() => createFetchedSkill('2.0.0', 'echo remote\n'))
    const check = await checkLegacySkillRemoteUpdate(SKILL_ID)
    if (check.state !== 'available') throw new Error('Expected an available update')
    await fs.promises.writeFile(path.join(skillDir, 'scripts', 'run.sh'), 'echo changed-after-check\n', 'utf-8')

    await expect(
      applyLegacySkillRemoteUpdate({ skillId: SKILL_ID, revision: check.revision, overwriteLocalChanges: true })
    ).rejects.toMatchObject({ code: skillErrorCodes.REMOTE_STALE })
    await expect(fs.promises.readFile(path.join(skillDir, 'scripts', 'run.sh'), 'utf-8')).resolves.toBe(
      'echo changed-after-check\n'
    )
  })

  it('does not treat a legacy SKILL.md-only hash as an installation baseline', async () => {
    const oldSkillDir = path.join(skillsRoot, 'writer')
    await writeSkill(oldSkillDir)
    await seedSkill(SKILL_ID, 'writer', { contentHash: 'legacy-skill-md-hash' })

    await expect(checkLegacySkillRemoteUpdate(SKILL_ID)).resolves.toEqual({
      state: 'unsupported',
      reason: 'missing_provenance'
    })

    const contentHash = await installer.computeContentHash(oldSkillDir)
    await dbh.db.update(agentGlobalSkillTable).set({ contentHash }).where(eq(agentGlobalSkillTable.id, SKILL_ID))
    fetchRemoteSkillMock.mockRejectedValue(new Error('offline'))
    await expect(checkLegacySkillRemoteUpdate(SKILL_ID)).rejects.toThrow('offline')
    await expect(fs.promises.readFile(path.join(oldSkillDir, 'SKILL.md'), 'utf-8')).resolves.toContain('version: 1.0.0')
  })

  it('does not offer remote updates for Clawhub provenance without a China-capable transport', async () => {
    const skillDir = path.join(skillsRoot, 'writer')
    await writeSkill(skillDir)
    await seedSkill(SKILL_ID, 'writer', { sourceUrl: 'https://clawhub.ai/owner/skills/writer' })

    await expect(checkLegacySkillRemoteUpdate(SKILL_ID)).resolves.toEqual({
      state: 'unsupported',
      reason: 'missing_provenance'
    })
    await expect(
      applyLegacySkillRemoteUpdate({ skillId: SKILL_ID, revision: 'unused', overwriteLocalChanges: false })
    ).rejects.toMatchObject({ code: skillErrorCodes.REMOTE_UNSUPPORTED })
    expect(fetchRemoteSkillMock).not.toHaveBeenCalled()
  })

  it('reports a legacy baseline with an edited managed copy and unchanged source as up_to_date', async () => {
    const skillDir = path.join(skillsRoot, 'writer')
    await writeSkill(skillDir, { supportingContent: 'echo baseline\n' })
    const legacyBaseline = await installer.computeLegacyContentHash(skillDir)
    await seedSkill(SKILL_ID, 'writer', { contentHash: legacyBaseline })
    // Managed edit after the legacy install.
    await fs.promises.writeFile(path.join(skillDir, 'scripts', 'run.sh'), 'echo local\n', 'utf-8')
    fetchRemoteSkillMock.mockImplementation(() => createFetchedSkill('1.0.0', 'echo baseline\n'))

    const check = await checkLegacySkillRemoteUpdate(SKILL_ID)
    expect(check).toMatchObject({ state: 'up_to_date', localChanges: true })

    // No `available` revision is issued for an unchanged source, so any apply is stale.
    if (check.state === 'available') throw new Error('Expected up_to_date for an unchanged legacy source')
    await expect(
      applyLegacySkillRemoteUpdate({ skillId: SKILL_ID, revision: 'stale', overwriteLocalChanges: true })
    ).rejects.toMatchObject({ code: skillErrorCodes.REMOTE_STALE })
    await expect(fs.promises.readFile(path.join(skillDir, 'scripts', 'run.sh'), 'utf-8')).resolves.toBe('echo local\n')
  })

  it('applies system file source changes while preserving skill identity', async () => {
    const { pathToFileURL } = await import('node:url')
    const sourceDir = await makeTempDir('system-source-')
    await writeSkill(sourceDir, { name: 'syswriter', supportingContent: 'echo v1\n' })
    const skillDir = path.join(skillsRoot, 'syswriter')
    await writeSkill(skillDir, { name: 'syswriter', supportingContent: 'echo v1\n' })
    const sourceUrl = pathToFileURL(await fs.promises.realpath(sourceDir)).href
    await seedSkill(SKILL_ID, 'syswriter', { source: 'system', sourcePluginId: null, sourceUrl })

    // Source changes to v2; managed copy is clean so no overwrite flag is needed.
    await fs.promises.writeFile(path.join(sourceDir, 'scripts', 'run.sh'), 'echo v2\n', 'utf-8')
    const check = await checkLegacySkillRemoteUpdate(SKILL_ID)
    expect(check).toMatchObject({ state: 'available', localChanges: false })
    if (check.state !== 'available') throw new Error('Expected an available system update')

    const updated = await applyLegacySkillRemoteUpdate({
      skillId: SKILL_ID,
      revision: check.revision,
      overwriteLocalChanges: false
    })
    expect(updated.id).toBe(SKILL_ID)
    await expect(fs.promises.readFile(path.join(skillDir, 'scripts', 'run.sh'), 'utf-8')).resolves.toBe('echo v2\n')
    const row = dbh.db.select().from(agentGlobalSkillTable).where(eq(agentGlobalSkillTable.id, SKILL_ID)).get()
    expect(row?.contentHash).toBe(await installer.computeContentHash(skillDir))
  })

  it('ignores nested git metadata and requires overwrite for locally added repositories', async () => {
    const { pathToFileURL } = await import('node:url')
    const sourceDir = await makeTempDir('system-git-source-')
    await writeSkill(sourceDir, { name: 'gitwriter', supportingContent: 'echo v1\n' })
    // A checked-out submodule carries nested `.git`; staging strips every `.git`
    // recursively so it must not poison the install baseline.
    await fs.promises.mkdir(path.join(sourceDir, 'vendor', 'helper', '.git'), { recursive: true })
    await fs.promises.writeFile(path.join(sourceDir, 'vendor', 'helper', '.git', 'HEAD'), 'ref: refs/heads/main\n')
    await fs.promises.writeFile(path.join(sourceDir, 'vendor', 'helper', 'helper.txt'), 'helper\n')
    const skillDir = path.join(skillsRoot, 'gitwriter')
    await writeSkill(skillDir, { name: 'gitwriter', supportingContent: 'echo v1\n' })
    await fs.promises.mkdir(path.join(skillDir, 'vendor', 'helper'), { recursive: true })
    await fs.promises.writeFile(path.join(skillDir, 'vendor', 'helper', 'helper.txt'), 'helper\n')
    const sourceUrl = pathToFileURL(await fs.promises.realpath(sourceDir)).href
    await seedSkill(SKILL_ID, 'gitwriter', { source: 'system', sourcePluginId: null, sourceUrl })

    // Nested `.git` in the source is excluded from both hashes: no false update.
    await expect(checkLegacySkillRemoteUpdate(SKILL_ID)).resolves.toMatchObject({
      state: 'up_to_date',
      localChanges: false
    })

    // A locally added repository (`git init` in the managed copy) is an explicit local
    // change: applying an upstream update without overwrite must be rejected.
    await fs.promises.mkdir(path.join(skillDir, '.git'))
    await fs.promises.writeFile(path.join(skillDir, '.git', 'HEAD'), 'ref: refs/heads/main\n')
    await fs.promises.writeFile(path.join(sourceDir, 'scripts', 'run.sh'), 'echo v2\n', 'utf-8')
    const check = await checkLegacySkillRemoteUpdate(SKILL_ID)
    expect(check).toMatchObject({ state: 'available', localChanges: true })
    if (check.state !== 'available') throw new Error('Expected an available update over a local git repo')
    await expect(
      applyLegacySkillRemoteUpdate({
        skillId: SKILL_ID,
        revision: check.revision,
        overwriteLocalChanges: false
      })
    ).rejects.toMatchObject({ code: skillErrorCodes.REMOTE_LOCAL_CHANGES })
  })
})
