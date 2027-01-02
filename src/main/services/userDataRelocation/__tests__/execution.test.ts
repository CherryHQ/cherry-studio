import fs from 'node:fs'
import type * as FsPromises from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { appStateTable } from '@data/db/schemas/appState'
import { enqueuePreferenceSync } from '@data/preferenceSyncState'
import { ThemeMode } from '@shared/data/preference/preferenceTypes'

const {
  appSetPathMock,
  bootConfigFlushMock,
  bootConfigGetMock,
  bootConfigPersistMock,
  bootConfigSetMock,
  electronState,
  relaunchMock,
  shutdownMock,
  updateProgressMock,
  windowCloseMock,
  windowHasWindowMock,
  windowIsUnavailableMock,
  windowOpenMock
} = vi.hoisted(() => ({
  appSetPathMock: vi.fn(),
  bootConfigFlushMock: vi.fn(),
  bootConfigGetMock: vi.fn(),
  bootConfigPersistMock: vi.fn(),
  bootConfigSetMock: vi.fn(),
  electronState: { isPackaged: true },
  relaunchMock: vi.fn(),
  shutdownMock: vi.fn().mockResolvedValue(undefined),
  updateProgressMock: vi.fn(),
  windowCloseMock: vi.fn(),
  windowHasWindowMock: vi.fn(() => true),
  windowIsUnavailableMock: vi.fn(() => false),
  windowOpenMock: vi.fn()
}))

let relocationState: Record<string, unknown>
let restartFromWindow: (() => Promise<boolean>) | undefined
const TASK_ID = '11111111-1111-4111-8111-111111111111'

vi.mock('@application', () => ({
  application: {
    getPath: (key: string, filename?: string) => {
      let root: unknown
      if (key === 'app.install') root = relocationState.installPath
      else if (key === 'cherry.home') root = relocationState.cherryHome
      else if (key in relocationState) root = relocationState[key]
      else root = path.join(String(relocationState.protectedRoot), key.replaceAll('.', '-'))
      return filename ? path.join(String(root), filename) : root
    },
    relaunch: relaunchMock,
    shutdown: shutdownMock
  }
}))
// userDataLocation is intentionally NOT mocked: the private commit step runs
// for real, so these flow tests cover the BootConfig commit transaction too.
// getNormalizedExecutablePath() resolves to app.getPath('exe') = '/mock/exe'.
vi.mock('@main/data/bootConfig', () => ({
  bootConfigService: {
    get: bootConfigGetMock,
    set: bootConfigSetMock,
    flush: bootConfigFlushMock,
    persist: bootConfigPersistMock
  }
}))
vi.mock('../window', () => ({
  openUserDataRelocationWindow: windowOpenMock
}))
vi.mock('electron', () => ({
  app: {
    get isPackaged() {
      return electronState.isPackaged
    },
    getPath: vi.fn((key: string) => (key === 'exe' ? '/mock/exe' : '/mock/unknown')),
    setPath: appSetPathMock,
    // Path constants redirect logs for unpackaged runs.
    setAppLogsPath: vi.fn(),
    whenReady: vi.fn().mockResolvedValue(undefined)
  }
}))

const roots: string[] = []

function prepareSkillExports() {
  const root = makeRoot()
  const source = path.join(root, 'source')
  const target = path.join(root, 'target')
  const relative = path.join('Data', 'Agents', '.claude', 'skills')
  const sourceSkill = path.join(source, relative, 'owned')
  const targetSkill = path.join(target, relative, 'owned')
  const exports = path.join(root, 'home', '.agents', 'skills')
  const exported = path.join(exports, 'owned')
  fs.mkdirSync(sourceSkill, { recursive: true })
  fs.writeFileSync(path.join(sourceSkill, 'SKILL.md'), '# original')
  fs.mkdirSync(exports, { recursive: true })
  fs.symlinkSync(sourceSkill, exported, process.platform === 'win32' ? 'junction' : 'dir')
  relocationState['app.userdata'] = source
  relocationState['feature.agents.claude.skills'] = path.join(source, relative)
  relocationState['external.agents.skills'] = exports
  relocationState['temp.user_data_relocation'] = pending(source, target)
  return { root, source, target, sourceSkill, targetSkill, exports, exported }
}

const fsPromisesMocks = vi.hoisted(() => ({
  cp: vi.fn<typeof FsPromises.cp>(),
  statfs: vi.fn<typeof FsPromises.statfs>(),
  symlink: vi.fn<typeof FsPromises.symlink>(),
  unlink: vi.fn<typeof FsPromises.unlink>()
}))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>()
  const overrides = {
    cp: fsPromisesMocks.cp,
    statfs: fsPromisesMocks.statfs,
    symlink: fsPromisesMocks.symlink,
    unlink: fsPromisesMocks.unlink
  }
  return { ...actual, ...overrides, default: { ...actual, ...overrides } }
})

function makeRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cherry-relocation-'))
  roots.push(root)
  return root
}

function pending(from: string, to: string, copy = true, taskId = TASK_ID) {
  return { status: 'pending' as const, taskId, from, to, copy }
}

function expectCommitted(target: string, previousMapping: Record<string, string> = {}) {
  expect(relocationState['app.user_data_path']).toEqual({ ...previousMapping, '/mock/exe': target })
  expect(relocationState['temp.user_data_relocation']).toBeNull()
  expect(bootConfigPersistMock).toHaveBeenCalledTimes(1)
}

function expectNotCommitted() {
  // persist() is only ever called by the commit step; failure paths use flush().
  expect(bootConfigPersistMock).not.toHaveBeenCalled()
}

type FsPromisesOverrides = Partial<{
  cp: typeof FsPromises.cp
  statfs: typeof FsPromises.statfs
  symlink: typeof FsPromises.symlink
  unlink: typeof FsPromises.unlink
}>

async function usePromises(overrides: FsPromisesOverrides = {}) {
  const actual = await vi.importActual<typeof FsPromises>('node:fs/promises')
  fsPromisesMocks.cp.mockReset().mockImplementation(overrides.cp ?? actual.cp)
  fsPromisesMocks.statfs.mockReset().mockImplementation(overrides.statfs ?? actual.statfs)
  fsPromisesMocks.symlink.mockReset().mockImplementation(overrides.symlink ?? actual.symlink)
  fsPromisesMocks.unlink.mockReset().mockImplementation(overrides.unlink ?? actual.unlink)
}

async function loadDomain() {
  return import('../index')
}

function createProfileTestRoots() {
  const original = fs.realpathSync(makeRoot())
  relocationState['app.userdata'] = original
  relocationState['feature.preference_sync.profile_registry'] = path.join(
    relocationState.cherryHome as string,
    'profiles'
  )
  relocationState['feature.preference_sync.profile_root'] = fs.realpathSync(makeRoot())
  return original
}

describe('Switching sync data profiles', () => {
  const db = setupTestDatabase({ wal: true })

  function saveJournal(folder: string, binding: string, mode: ThemeMode) {
    db.db.delete(appStateTable).run()
    enqueuePreferenceSync(db.db, binding, { key: 'ui.theme_mode', value: mode })
    const target = path.join(folder, 'Data', 'cherrystudio.sqlite')
    fs.mkdirSync(path.dirname(target), { recursive: true })
    db.sqlite.prepare('VACUUM INTO ?').run(target)
    return target
  }

  function readJournal(file: string) {
    const sqlite = new Database(file, { readonly: true, fileMustExist: true })
    try {
      const row = sqlite.prepare("SELECT value FROM app_state WHERE key='sync.preferences.v1'").get() as {
        value: string
      }
      return JSON.parse(row.value)
    } finally {
      sqlite.close()
    }
  }

  it('creates an empty profile and switches A → B → A without moving either pending queue', async () => {
    const original = createProfileTestRoots()
    const originalDb = saveJournal(original, 'account-a', ThemeMode.dark)
    fs.mkdirSync(path.join(original, 'Credentials'))
    fs.writeFileSync(path.join(original, 'Credentials', 'cherry-account.json'), 'fixture-a')
    const { listSyncProfiles, runUserDataRelocation } = await loadDomain()
    const { IpcRouter } = await import('@main/ipc/IpcRouter')
    const { preferenceSyncHandlers } = await import('@main/ipc/handlers/preferenceSync')
    const { preferenceSyncRequestSchemas } = await import('@shared/ipc/schemas/preferenceSync')
    const { resolveUserDataLocation } = await import('@main/core/preboot/userDataLocation')
    const router = new IpcRouter(preferenceSyncRequestSchemas, preferenceSyncHandlers)
    const stage = (input: unknown) =>
      router.dispatch('preference_sync.profiles.switch', input, { senderId: 'settings' })
    await expect(stage({ mode: 'create', name: 'Work', confirmed: false })).rejects.toThrow(/Invalid input/)
    await stage({ mode: 'create', name: 'Work', confirmed: true })

    const destination = (relocationState['temp.user_data_relocation'] as { to: string }).to
    expect(relocationState['temp.user_data_relocation']).toMatchObject({ from: original, to: destination, copy: false })
    expect(bootConfigPersistMock.mock.invocationCallOrder[0]).toBeLessThan(shutdownMock.mock.invocationCallOrder[0])
    expect(shutdownMock.mock.invocationCallOrder[0]).toBeLessThan(relaunchMock.mock.invocationCallOrder[0])
    expect(fs.readdirSync(destination)).toEqual([])
    expect(await runUserDataRelocation()).toBe('handled')
    expect(relocationState['app.user_data_path']).toEqual({ '/mock/exe': destination })
    resolveUserDataLocation()
    expect(appSetPathMock).toHaveBeenLastCalledWith('userData', destination)
    relocationState['app.userdata'] = destination

    expect(fs.readdirSync(destination)).toEqual([])
    const workDb = saveJournal(destination, 'account-b', ThemeMode.light)
    const { profiles } = await listSyncProfiles()
    expect(profiles).toEqual(
      expect.arrayContaining([
        { id: expect.any(String), current: true, name: 'Work' },
        { id: expect.any(String), current: false, name: null }
      ])
    )
    const prior = profiles.find(({ current }) => !current)!
    await stage({ mode: 'switch', id: prior.id, confirmed: true })
    expect(await runUserDataRelocation()).toBe('handled')
    expect(relocationState['app.user_data_path']).toEqual({ '/mock/exe': original })
    resolveUserDataLocation()
    expect(appSetPathMock).toHaveBeenLastCalledWith('userData', original)
    expect(fs.readFileSync(path.join(original, 'Credentials', 'cherry-account.json'), 'utf8')).toBe('fixture-a')
    expect(fs.existsSync(path.join(destination, 'Credentials', 'cherry-account.json'))).toBe(false)
    expect(readJournal(originalDb)).toMatchObject({
      binding: 'account-a',
      pending: { 'ui.theme_mode': { preference: { value: 'dark' } } }
    })
    expect(readJournal(workDb)).toMatchObject({
      binding: 'account-b',
      pending: { 'ui.theme_mode': { preference: { value: 'light' } } }
    })
    expect(fsPromisesMocks.cp).not.toHaveBeenCalled()
  })

  it('keeps the current profile open when the switch cannot be persisted', async () => {
    const original = createProfileTestRoots()
    const file = saveJournal(original, 'account-a', ThemeMode.dark)
    const { switchSyncProfile } = await loadDomain()
    bootConfigPersistMock.mockImplementationOnce(() => {
      throw new Error('fixture disk full')
    })
    await expect(switchSyncProfile({ mode: 'create', name: 'Work', confirmed: true })).rejects.toThrow(/disk full/)
    expect(relocationState['temp.user_data_relocation']).toBeNull()
    expect(relocationState['app.userdata']).toBe(original)
    expect(shutdownMock).not.toHaveBeenCalled()
    expect(relaunchMock).not.toHaveBeenCalled()
    expect(readJournal(file)).toMatchObject({ binding: 'account-a', pending: { 'ui.theme_mode': expect.any(Object) } })
  })
})

beforeEach(async () => {
  vi.resetModules()
  vi.clearAllMocks()
  electronState.isPackaged = true
  await usePromises()

  const appTemp = makeRoot()
  relocationState = {
    installPath: makeRoot(),
    cherryHome: makeRoot(),
    protectedRoot: makeRoot(),
    'app.temp': appTemp,
    'app.userdata': null,
    'temp.user_data_relocation': null
  }
  bootConfigGetMock.mockImplementation((key: string) => relocationState[key])
  bootConfigSetMock.mockImplementation((key: string, value: unknown) => {
    relocationState[key] = value
  })
  windowHasWindowMock.mockReturnValue(true)
  windowIsUnavailableMock.mockReturnValue(false)
  windowOpenMock.mockImplementation((options: { onRestart(): Promise<boolean> }) => {
    restartFromWindow = options.onRestart
    return {
      waitForReady: () => Promise.resolve(),
      updateProgress: updateProgressMock,
      hasWindow: windowHasWindowMock,
      isUnavailable: windowIsUnavailableMock,
      close: windowCloseMock
    }
  })
})

afterEach(() => {
  restartFromWindow = undefined
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

describe('userDataRelocation execution', () => {
  it('retargets owned skill exports during a copy without changing user-owned entries', async () => {
    const fixture = prepareSkillExports()
    const userSkill = path.join(fixture.root, 'user-skill')
    const userLink = path.join(fixture.exports, 'user-link')
    const userDirectory = path.join(fixture.exports, 'user-directory')
    fs.mkdirSync(userSkill)
    fs.writeFileSync(path.join(userSkill, 'SKILL.md'), '# user')
    fs.symlinkSync(userSkill, userLink, process.platform === 'win32' ? 'junction' : 'dir')
    fs.mkdirSync(userDirectory)
    fs.writeFileSync(path.join(userDirectory, 'SKILL.md'), '# user directory')
    const { runUserDataRelocation } = await loadDomain()

    await runUserDataRelocation()

    expectCommitted(fixture.target)
    fs.writeFileSync(path.join(fixture.sourceSkill, 'SKILL.md'), '# retained old profile')
    expect(fs.realpathSync(fixture.exported)).toBe(fs.realpathSync(fixture.targetSkill))
    expect(fs.readFileSync(path.join(fixture.exported, 'SKILL.md'), 'utf8')).toBe('# original')
    expect(fs.realpathSync(userLink)).toBe(fs.realpathSync(userSkill))
    expect(fs.readFileSync(path.join(userDirectory, 'SKILL.md'), 'utf8')).toBe('# user directory')
  })

  it('restores skill exports to the retained source if committing the new profile fails', async () => {
    const fixture = prepareSkillExports()
    bootConfigPersistMock.mockImplementationOnce(() => {
      throw new Error('commit failed')
    })
    const { runUserDataRelocation } = await loadDomain()

    await runUserDataRelocation()

    expect(relocationState['temp.user_data_relocation']).toMatchObject({ status: 'failed', error: 'commit failed' })
    expect(fs.existsSync(fixture.target)).toBe(false)
    expect(fs.realpathSync(fixture.exported)).toBe(fs.realpathSync(fixture.sourceSkill))
    expect(fs.readFileSync(path.join(fixture.exported, 'SKILL.md'), 'utf8')).toBe('# original')
  })

  it('restores an export when creating its relocated link fails', async () => {
    const fixture = prepareSkillExports()
    fsPromisesMocks.symlink.mockRejectedValueOnce(new Error('export denied'))
    const { runUserDataRelocation } = await loadDomain()

    await runUserDataRelocation()

    expect(relocationState['temp.user_data_relocation']).toMatchObject({ status: 'failed', error: 'export denied' })
    expect(fs.existsSync(fixture.target)).toBe(false)
    expect(fs.realpathSync(fixture.exported)).toBe(fs.realpathSync(fixture.sourceSkill))
  })

  it('preserves a partially retargeted profile until export restoration can succeed', async () => {
    const fixture = prepareSkillExports()
    const secondSource = path.join(path.dirname(fixture.sourceSkill), 'second')
    const secondExport = path.join(fixture.exports, 'second')
    fs.mkdirSync(secondSource)
    fs.writeFileSync(path.join(secondSource, 'SKILL.md'), '# second')
    fs.symlinkSync(secondSource, secondExport, process.platform === 'win32' ? 'junction' : 'dir')
    const actual = await vi.importActual<typeof FsPromises>('node:fs/promises')
    const permissionError = Object.assign(new Error('export directory is unwritable'), { code: 'EACCES' })
    let denied = false
    let relocatedExport: string | undefined
    fsPromisesMocks.symlink.mockImplementation(async (target, entry, type) => {
      await actual.symlink(target, entry, type)
      if (String(target).startsWith(fixture.target + path.sep)) {
        relocatedExport = String(entry)
        denied = true
      }
    })
    fsPromisesMocks.unlink.mockImplementation(async (entry) => {
      if (denied) throw permissionError
      await actual.unlink(entry)
    })
    const { runUserDataRelocation } = await loadDomain()

    await runUserDataRelocation()

    expectNotCommitted()
    expect(relocationState['temp.user_data_relocation']).toMatchObject({
      status: 'failed',
      taskId: TASK_ID,
      from: fixture.source,
      to: fixture.target,
      copy: true
    })
    expect(fs.existsSync(fixture.target)).toBe(true)
    expect(fs.existsSync(path.join(fixture.target, '.cherry-relocation-owner.json'))).toBe(true)
    expect(relocatedExport).toBeDefined()
    expect(fs.readFileSync(path.join(relocatedExport!, 'SKILL.md'), 'utf8')).toMatch(/^# (original|second)$/)

    await restartFromWindow?.()
    expect(relocationState['temp.user_data_relocation']).toMatchObject({ status: 'failed', taskId: TASK_ID })
    expect(fs.existsSync(fixture.target)).toBe(true)
    expect(relaunchMock).not.toHaveBeenCalled()

    await runUserDataRelocation()
    denied = false
    await restartFromWindow?.()

    expect(relocationState['temp.user_data_relocation']).toBeNull()
    expect(fs.existsSync(fixture.target)).toBe(false)
    expect(fs.realpathSync(fixture.exported)).toBe(fs.realpathSync(fixture.sourceSkill))
    expect(fs.realpathSync(secondExport)).toBe(fs.realpathSync(secondSource))
    expect(relaunchMock).toHaveBeenCalledOnce()
  })

  it('restores exports from an interrupted promotion even when the next copy fails', async () => {
    const fixture = prepareSkillExports()
    fs.mkdirSync(fixture.targetSkill, { recursive: true })
    fs.writeFileSync(path.join(fixture.targetSkill, 'SKILL.md'), '# interrupted')
    fs.writeFileSync(
      path.join(fixture.target, '.cherry-relocation-owner.json'),
      JSON.stringify({
        kind: 'cherry-studio-user-data-relocation',
        taskId: TASK_ID
      })
    )
    fs.unlinkSync(fixture.exported)
    fs.symlinkSync(fixture.targetSkill, fixture.exported, process.platform === 'win32' ? 'junction' : 'dir')
    fsPromisesMocks.cp.mockRejectedValueOnce(new Error('retry copy failed'))
    const { runUserDataRelocation } = await loadDomain()

    await runUserDataRelocation()

    expect(relocationState['temp.user_data_relocation']).toMatchObject({ status: 'failed', error: 'retry copy failed' })
    expect(fs.existsSync(fixture.target)).toBe(false)
    expect(fs.realpathSync(fixture.exported)).toBe(fs.realpathSync(fixture.sourceSkill))
    expect(fs.readFileSync(path.join(fixture.exported, 'SKILL.md'), 'utf8')).toBe('# original')
  })

  it('prepares a fresh temporary sessionData directory for a pending copy', async () => {
    const root = makeRoot()
    const source = path.join(root, 'source')
    const target = path.join(root, 'target')
    fs.mkdirSync(source)
    fs.mkdirSync(target)
    relocationState['app.userdata'] = source
    relocationState['temp.user_data_relocation'] = pending(source, target)

    const { runUserDataRelocation } = await loadDomain()

    await expect(runUserDataRelocation()).resolves.toBe('handled')
    const sessionDataPath = appSetPathMock.mock.calls[0]?.[1]
    expect(sessionDataPath).toEqual(expect.any(String))
    expect(
      String(sessionDataPath).startsWith(
        path.join(String(relocationState['app.temp']), 'relocation-session', `${TASK_ID}-`)
      )
    ).toBe(true)
    expect(fs.statSync(String(sessionDataPath)).isDirectory()).toBe(true)
  })

  it('clears a stale request whose source is not the currently resolved userData', async () => {
    const root = makeRoot()
    const current = path.join(root, 'current')
    const stale = path.join(root, 'stale')
    const target = path.join(root, 'target')
    fs.mkdirSync(current)
    fs.mkdirSync(stale)
    relocationState['app.userdata'] = current
    relocationState['temp.user_data_relocation'] = pending(stale, target)

    const { runUserDataRelocation } = await loadDomain()

    await expect(runUserDataRelocation()).resolves.toBe('skipped')
    expect(relocationState['temp.user_data_relocation']).toBeNull()
    expect(appSetPathMock).not.toHaveBeenCalled()
    expect(windowOpenMock).not.toHaveBeenCalled()
  })

  it('skips unpackaged development runs before even reading BootConfig', async () => {
    electronState.isPackaged = false
    relocationState['temp.user_data_relocation'] = pending('/old/data', '/new/data')

    const { runUserDataRelocation } = await loadDomain()

    await expect(runUserDataRelocation()).resolves.toBe('skipped')
    expect(bootConfigGetMock).not.toHaveBeenCalled()
    expect(bootConfigSetMock).not.toHaveBeenCalled()
    expect(bootConfigFlushMock).not.toHaveBeenCalled()
    expect(appSetPathMock).not.toHaveBeenCalled()
    expect(windowOpenMock).not.toHaveBeenCalled()
  })

  it('skips a launch with no relocation state without clearing anything', async () => {
    const { runUserDataRelocation } = await loadDomain()

    await expect(runUserDataRelocation()).resolves.toBe('skipped')
    expect(bootConfigSetMock).not.toHaveBeenCalled()
    expect(bootConfigFlushMock).not.toHaveBeenCalled()
    expect(appSetPathMock).not.toHaveBeenCalled()
    expect(windowOpenMock).not.toHaveBeenCalled()
  })

  it('validates relocation paths before cleaning recovery artifacts', async () => {
    const root = makeRoot()
    const source = path.join(root, 'source')
    const target = path.join(source, 'target')
    const workPath = path.join(source, `.target.cherry-relocation-${TASK_ID}-work`)
    fs.mkdirSync(source)
    fs.mkdirSync(workPath)
    fs.writeFileSync(path.join(workPath, 'partial.txt'), 'keep')
    relocationState['app.userdata'] = source
    relocationState['temp.user_data_relocation'] = pending(source, target)

    const { runUserDataRelocation } = await loadDomain()
    await expect(runUserDataRelocation()).resolves.toBe('handled')

    expect(fs.readFileSync(path.join(workPath, 'partial.txt'), 'utf8')).toBe('keep')
    expectNotCommitted()
  })

  it('refuses an existing target that carries an active Chromium singleton marker', async () => {
    const root = makeRoot()
    const source = path.join(root, 'source')
    const target = path.join(root, 'target')
    fs.mkdirSync(source)
    fs.writeFileSync(path.join(source, 'new.txt'), 'new')
    fs.mkdirSync(target)
    fs.writeFileSync(path.join(target, 'SingletonLock'), 'owned')
    relocationState['app.userdata'] = source
    relocationState['temp.user_data_relocation'] = pending(source, target, true)

    const { runUserDataRelocation } = await loadDomain()
    await expect(runUserDataRelocation()).resolves.toBe('handled')

    expect(fs.readFileSync(path.join(target, 'SingletonLock'), 'utf8')).toBe('owned')
    expectNotCommitted()
    expect(relocationState['temp.user_data_relocation']).toMatchObject({
      status: 'failed',
      copy: true
    })
  })

  it('refuses to copy into an unknown non-empty target and preserves every existing file', async () => {
    const root = makeRoot()
    const source = path.join(root, 'source')
    const target = path.join(root, 'target')
    fs.mkdirSync(source)
    fs.writeFileSync(path.join(source, 'new.txt'), 'new')
    fs.mkdirSync(target)
    fs.writeFileSync(path.join(target, 'old.txt'), 'old')
    fs.mkdirSync(path.join(target, 'old-folder'))
    fs.writeFileSync(path.join(target, 'old-folder', 'nested.txt'), 'nested')
    relocationState['app.userdata'] = source
    relocationState['temp.user_data_relocation'] = pending(source, target)

    const { runUserDataRelocation } = await loadDomain()
    await expect(runUserDataRelocation()).resolves.toBe('handled')

    expect(fs.readFileSync(path.join(target, 'old.txt'), 'utf8')).toBe('old')
    expect(fs.readFileSync(path.join(target, 'old-folder', 'nested.txt'), 'utf8')).toBe('nested')
    expect(fs.existsSync(path.join(target, 'new.txt'))).toBe(false)
    expectNotCommitted()
  })

  it('excludes active Singleton markers when copying the userData root', async () => {
    const root = makeRoot()
    const source = path.join(root, 'source')
    const target = path.join(root, 'target')
    fs.mkdirSync(source)
    fs.writeFileSync(path.join(source, 'data.txt'), 'data')
    fs.writeFileSync(path.join(source, 'SingletonLock'), 'lock')
    fs.writeFileSync(path.join(source, 'SingletonSocket'), 'socket')
    fs.writeFileSync(path.join(source, 'SingletonCookie'), 'cookie')
    relocationState['app.userdata'] = source
    relocationState['temp.user_data_relocation'] = pending(source, target)

    const { runUserDataRelocation } = await loadDomain()
    await expect(runUserDataRelocation()).resolves.toBe('handled')

    expect(fs.readFileSync(path.join(target, 'data.txt'), 'utf8')).toBe('data')
    expect(fs.existsSync(path.join(target, 'SingletonLock'))).toBe(false)
    expect(fs.existsSync(path.join(target, 'SingletonSocket'))).toBe(false)
    expect(fs.existsSync(path.join(target, 'SingletonCookie'))).toBe(false)
    expectCommitted(target)
  })

  it('excludes the path-registry data-reset marker when copying the userData root', async () => {
    const root = makeRoot()
    const source = path.join(root, 'source')
    const target = path.join(root, 'target')
    const markerBasename = 'reset-transaction.json'
    fs.mkdirSync(source)
    fs.writeFileSync(path.join(source, 'data.txt'), 'data')
    fs.writeFileSync(path.join(source, markerBasename), JSON.stringify({ status: 'pending' }))
    relocationState['app.userdata'] = source
    relocationState['feature.data_reset.marker_file'] = path.join(source, markerBasename)
    relocationState['temp.user_data_relocation'] = pending(source, target)

    const { runUserDataRelocation } = await loadDomain()
    await expect(runUserDataRelocation()).resolves.toBe('handled')

    expect(fs.readFileSync(path.join(target, 'data.txt'), 'utf8')).toBe('data')
    expect(fs.existsSync(path.join(target, markerBasename))).toBe(false)
    expectCommitted(target)
  })

  it('materializes symlinks without creating links in the target', async () => {
    const root = makeRoot()
    const source = path.join(root, 'source')
    const target = path.join(root, 'target')
    const realDirectory = path.join(source, 'real')
    fs.mkdirSync(realDirectory, { recursive: true })
    fs.writeFileSync(path.join(realDirectory, 'data.txt'), 'data')
    fs.symlinkSync(
      realDirectory,
      path.join(source, 'directory-link'),
      process.platform === 'win32' ? 'junction' : 'dir'
    )
    if (process.platform !== 'win32') {
      fs.symlinkSync(path.join(realDirectory, 'data.txt'), path.join(source, 'file-link'), 'file')
    }
    relocationState['app.userdata'] = source
    relocationState['temp.user_data_relocation'] = pending(source, target)
    const permissionError = Object.assign(new Error('operation not permitted'), { code: 'EPERM' })
    const symlinkMock = vi.fn<typeof FsPromises.symlink>().mockRejectedValue(permissionError)
    await usePromises({ symlink: symlinkMock })

    const { runUserDataRelocation } = await loadDomain()
    await expect(runUserDataRelocation()).resolves.toBe('handled')

    expect(symlinkMock).not.toHaveBeenCalled()
    expect(fs.lstatSync(path.join(target, 'directory-link')).isSymbolicLink()).toBe(false)
    expect(fs.readFileSync(path.join(target, 'directory-link', 'data.txt'), 'utf8')).toBe('data')
    if (process.platform !== 'win32') {
      expect(fs.lstatSync(path.join(target, 'file-link')).isSymbolicLink()).toBe(false)
      expect(fs.readFileSync(path.join(target, 'file-link'), 'utf8')).toBe('data')
    }
    expectCommitted(target)
  })

  it('skips a circular directory symlink while materializing the rest of the tree', async () => {
    const root = makeRoot()
    const source = path.join(root, 'source')
    const target = path.join(root, 'target')
    const backups = path.join(source, 'backups')
    fs.mkdirSync(backups, { recursive: true })
    fs.writeFileSync(path.join(backups, 'data.txt'), 'data')
    fs.symlinkSync(backups, path.join(backups, 'current'), process.platform === 'win32' ? 'junction' : 'dir')
    relocationState['app.userdata'] = source
    relocationState['temp.user_data_relocation'] = pending(source, target)

    const { runUserDataRelocation } = await loadDomain()
    await expect(runUserDataRelocation()).resolves.toBe('handled')

    expect(fs.readFileSync(path.join(target, 'backups', 'data.txt'), 'utf8')).toBe('data')
    expect(fs.existsSync(path.join(target, 'backups', 'current'))).toBe(false)
    expectCommitted(target)
  })

  it('skips a broken symlink whose target traverses a file', async () => {
    const root = makeRoot()
    const source = path.join(root, 'source')
    const target = path.join(root, 'target')
    const obstructingFile = path.join(source, 'not-a-directory')
    fs.mkdirSync(source)
    fs.writeFileSync(path.join(source, 'data.txt'), 'data')
    fs.writeFileSync(obstructingFile, 'file')
    fs.symlinkSync(
      path.join(obstructingFile, 'child'),
      path.join(source, 'broken-link'),
      process.platform === 'win32' ? 'junction' : 'dir'
    )
    relocationState['app.userdata'] = source
    relocationState['temp.user_data_relocation'] = pending(source, target)

    const { runUserDataRelocation } = await loadDomain()
    await expect(runUserDataRelocation()).resolves.toBe('handled')

    expect(fs.readFileSync(path.join(target, 'data.txt'), 'utf8')).toBe('data')
    expect(fs.existsSync(path.join(target, 'broken-link'))).toBe(false)
    expectCommitted(target)
  })

  it('tolerates a source file that vanishes between enumeration and copy', async () => {
    const root = makeRoot()
    const source = path.join(root, 'source')
    const target = path.join(root, 'target')
    fs.mkdirSync(source)
    fs.writeFileSync(path.join(source, 'volatile.txt'), 'cache')
    relocationState['app.userdata'] = source
    relocationState['temp.user_data_relocation'] = pending(source, target)

    await usePromises({
      cp: vi.fn<typeof FsPromises.cp>().mockImplementation(async (_source, destination, options) => {
        const sourcePath = path.join(source, 'volatile.txt')
        fs.mkdirSync(String(destination), { recursive: true })
        fs.rmSync(sourcePath)
        const shouldCopy = await options?.filter?.(sourcePath, path.join(String(destination), 'volatile.txt'))
        expect(shouldCopy).toBe(false)
      })
    })
    const { runUserDataRelocation } = await loadDomain()
    await expect(runUserDataRelocation()).resolves.toBe('handled')

    expectCommitted(target)
    expect(updateProgressMock).toHaveBeenCalledWith(expect.objectContaining({ stage: 'completed' }))
  })

  it('rejects insufficient free space before moving or creating the target', async () => {
    const root = makeRoot()
    const source = path.join(root, 'source')
    const target = path.join(root, 'target')
    fs.mkdirSync(source)
    fs.writeFileSync(path.join(source, 'data.txt'), 'data')
    relocationState['app.userdata'] = source
    relocationState['temp.user_data_relocation'] = pending(source, target)

    await usePromises({ statfs: vi.fn().mockResolvedValue({ bsize: 1, bavail: 3, blocks: 10 }) })
    const { runUserDataRelocation } = await loadDomain()
    await expect(runUserDataRelocation()).resolves.toBe('handled')

    expect(fs.existsSync(target)).toBe(false)
    expectNotCommitted()
    expect(relocationState['temp.user_data_relocation']).toMatchObject({
      status: 'failed',
      error: expect.stringContaining('not enough free space')
    })
    expect(bootConfigFlushMock).toHaveBeenCalledTimes(1)
  })

  it.each(['outside', 'inside'])(
    'keeps failed state until continuing on the old path (%s target)',
    async (location) => {
      const root = makeRoot()
      const source = path.join(root, 'source')
      const target = path.join(location === 'inside' ? source : root, 'target')
      fs.mkdirSync(source)
      relocationState['app.userdata'] = source
      relocationState['temp.user_data_relocation'] = {
        status: 'failed',
        taskId: TASK_ID,
        from: source,
        to: target,
        copy: true,
        error: 'copy failed',
        failedAt: '2026-07-13T00:00:00.000Z'
      }

      const { runUserDataRelocation } = await loadDomain()
      await expect(runUserDataRelocation()).resolves.toBe('handled')

      expect(appSetPathMock).not.toHaveBeenCalled()
      expect(relocationState['temp.user_data_relocation']).toMatchObject({ status: 'failed' })
      expect(updateProgressMock).toHaveBeenCalledWith(
        expect.objectContaining({ stage: 'failed', error: 'copy failed' })
      )

      await restartFromWindow?.()
      expect(relocationState['temp.user_data_relocation']).toBeNull()
      expect(bootConfigFlushMock).toHaveBeenCalledTimes(1)
      expect(relaunchMock).toHaveBeenCalledTimes(1)
    }
  )

  it('fails the relocation instead of crashing when the temporary sessionData cannot be prepared', async () => {
    const root = makeRoot()
    const source = path.join(root, 'source')
    const target = path.join(root, 'target')
    fs.mkdirSync(source)
    fs.writeFileSync(path.join(source, 'data.txt'), 'data')
    const blockedTemp = path.join(root, 'blocked-temp')
    fs.writeFileSync(blockedTemp, 'not a directory')
    relocationState['app.temp'] = blockedTemp
    relocationState['app.userdata'] = source
    relocationState['temp.user_data_relocation'] = pending(source, target)

    const { runUserDataRelocation } = await loadDomain()

    await expect(runUserDataRelocation()).resolves.toBe('handled')
    expect(appSetPathMock).not.toHaveBeenCalled()
    expect(relocationState['temp.user_data_relocation']).toMatchObject({
      status: 'failed',
      taskId: TASK_ID,
      error: expect.stringContaining('failed to prepare isolated sessionData')
    })
    expect(updateProgressMock).toHaveBeenCalledWith(
      expect.objectContaining({
        stage: 'failed',
        error: expect.stringContaining('failed to prepare isolated sessionData')
      })
    )
    expect(fs.existsSync(target)).toBe(false)
  })

  it('copies successfully into a new target and merges the executable mapping', async () => {
    const root = makeRoot()
    const source = path.join(root, 'source')
    const target = path.join(root, 'target')
    fs.mkdirSync(source)
    fs.writeFileSync(path.join(source, 'data.txt'), 'data')
    relocationState['app.userdata'] = source
    relocationState['temp.user_data_relocation'] = pending(source, target)
    // Pre-existing mapping for another executable must survive the commit.
    relocationState['app.user_data_path'] = { '/other/exe': '/other/data' }

    const { runUserDataRelocation } = await loadDomain()
    await expect(runUserDataRelocation()).resolves.toBe('handled')

    expect(fs.readFileSync(path.join(target, 'data.txt'), 'utf8')).toBe('data')
    expect(fs.existsSync(path.join(target, '.cherry-relocation-owner.json'))).toBe(false)
    expectCommitted(target, { '/other/exe': '/other/data' })
  })

  it('publishes file-granularity copy progress clamped to the scanned total', async () => {
    const root = makeRoot()
    const source = path.join(root, 'source')
    const target = path.join(root, 'target')
    fs.mkdirSync(source)
    fs.writeFileSync(path.join(source, 'a.bin'), Buffer.alloc(60))
    fs.writeFileSync(path.join(source, 'b.bin'), Buffer.alloc(40))
    relocationState['app.userdata'] = source
    relocationState['temp.user_data_relocation'] = pending(source, target)

    const { runUserDataRelocation } = await loadDomain()
    await expect(runUserDataRelocation()).resolves.toBe('handled')

    const copying = updateProgressMock.mock.calls
      .map((call) => call[0] as { stage: string; bytesCopied: number; bytesTotal: number })
      .filter((progress) => progress.stage === 'copying')
    // Initial 0, one publish per file (each crosses an integer percent), and
    // the unconditional (total, total) publish after fsp.cp returns.
    expect(copying[0]).toMatchObject({ bytesCopied: 0, bytesTotal: 100 })
    expect(copying.at(-1)).toMatchObject({ bytesCopied: 100, bytesTotal: 100 })
    expect(copying.length).toBeGreaterThanOrEqual(3)
    const series = copying.map((progress) => progress.bytesCopied)
    expect(series).toEqual([...series].sort((a, b) => a - b))
    for (const progress of copying) {
      expect(progress.bytesCopied).toBeLessThanOrEqual(progress.bytesTotal)
    }
    expectCommitted(target)
  })

  it('switches to any existing non-empty directory without modifying its files', async () => {
    const root = makeRoot()
    const source = path.join(root, 'source')
    const target = path.join(root, 'target')
    fs.mkdirSync(source)
    fs.mkdirSync(target)
    fs.writeFileSync(path.join(target, 'arbitrary-document.xlsx'), 'existing file')
    relocationState['app.userdata'] = source
    relocationState['temp.user_data_relocation'] = pending(source, target, false)

    const { inspectUserDataRelocationTarget, runUserDataRelocation } = await loadDomain()

    expect(inspectUserDataRelocationTarget(target)).toEqual({
      valid: true,
      targetEmpty: false
    })
    await expect(runUserDataRelocation()).resolves.toBe('handled')

    expect(fs.readFileSync(path.join(target, 'arbitrary-document.xlsx'), 'utf8')).toBe('existing file')
    expect(fs.readdirSync(target)).toEqual(['arbitrary-document.xlsx'])
    // A switch never reads the source tree, so it must not depend on the temp
    // filesystem through sessionData isolation.
    expect(appSetPathMock).not.toHaveBeenCalled()
    expectCommitted(target)
  })

  it('preserves a target populated while the source is being scanned', async () => {
    const root = makeRoot()
    const source = path.join(root, 'source')
    const target = path.join(root, 'target')
    fs.mkdirSync(source)
    fs.mkdirSync(target)
    fs.writeFileSync(path.join(source, 'data.txt'), 'data')
    relocationState['app.userdata'] = source
    relocationState['temp.user_data_relocation'] = pending(source, target)

    await usePromises({
      statfs: vi.fn().mockImplementation(async () => {
        fs.writeFileSync(path.join(target, 'arrived-during-scan.txt'), 'keep')
        return { bsize: 1, bavail: 1_000_000, blocks: 1_000_000 }
      })
    })
    const { runUserDataRelocation } = await loadDomain()
    await expect(runUserDataRelocation()).resolves.toBe('handled')

    expect(fs.readFileSync(path.join(target, 'arrived-during-scan.txt'), 'utf8')).toBe('keep')
    expect(fs.existsSync(path.join(target, 'data.txt'))).toBe(false)
    expectNotCommitted()
  })

  it('restores an empty claimed target when a locked source file aborts the copy', async () => {
    const root = makeRoot()
    const source = path.join(root, 'source')
    const target = path.join(root, 'target')
    fs.mkdirSync(source)
    fs.mkdirSync(target)
    fs.writeFileSync(path.join(source, 'locked.db'), 'data')
    relocationState['app.userdata'] = source
    relocationState['temp.user_data_relocation'] = pending(source, target)

    await usePromises({
      cp: vi
        .fn<typeof FsPromises.cp>()
        .mockRejectedValue(Object.assign(new Error('file is locked'), { code: 'EACCES' }))
    })
    const { runUserDataRelocation } = await loadDomain()
    await expect(runUserDataRelocation()).resolves.toBe('handled')

    expect(fs.readdirSync(target)).toEqual([])
    expectNotCommitted()
    expect(relocationState['temp.user_data_relocation']).toMatchObject({ status: 'failed', taskId: TASK_ID })
  })

  it('rolls back the promoted target and the in-memory mapping when the BootConfig commit cannot persist', async () => {
    const root = makeRoot()
    const source = path.join(root, 'source')
    const target = path.join(root, 'target')
    fs.mkdirSync(source)
    fs.writeFileSync(path.join(source, 'data.txt'), 'data')
    relocationState['app.userdata'] = source
    relocationState['temp.user_data_relocation'] = pending(source, target)
    relocationState['app.user_data_path'] = { '/other/exe': '/other/data' }
    bootConfigPersistMock.mockImplementationOnce(() => {
      throw new Error('boot config disk full')
    })

    const { runUserDataRelocation } = await loadDomain()
    await expect(runUserDataRelocation()).resolves.toBe('handled')

    expect(fs.readFileSync(path.join(source, 'data.txt'), 'utf8')).toBe('data')
    expect(fs.existsSync(target)).toBe(false)
    // The in-memory compensation restored the mapping the failed persist had staged.
    expect(relocationState['app.user_data_path']).toEqual({ '/other/exe': '/other/data' })
    expect(relocationState['temp.user_data_relocation']).toMatchObject({
      status: 'failed',
      error: 'boot config disk full'
    })
  })

  it('resumes after a power loss by deleting a matching owned work tree only', async () => {
    const root = makeRoot()
    const source = path.join(root, 'source')
    const target = path.join(root, 'target')
    const work = path.join(root, `.target.cherry-relocation-${TASK_ID}-work`)
    fs.mkdirSync(source)
    fs.writeFileSync(path.join(source, 'data.txt'), 'data')
    fs.mkdirSync(work)
    fs.writeFileSync(
      path.join(work, '.cherry-relocation-owner.json'),
      JSON.stringify({ kind: 'cherry-studio-user-data-relocation', taskId: TASK_ID })
    )
    fs.writeFileSync(path.join(work, 'partial.txt'), 'partial')
    relocationState['app.userdata'] = source
    relocationState['temp.user_data_relocation'] = pending(source, target)

    const { runUserDataRelocation } = await loadDomain()
    await expect(runUserDataRelocation()).resolves.toBe('handled')

    expect(fs.existsSync(work)).toBe(false)
    expect(fs.readFileSync(path.join(target, 'data.txt'), 'utf8')).toBe('data')
    expectCommitted(target)
  })

  it('recovers a power loss after promotion by removing only the owned promoted target', async () => {
    const root = makeRoot()
    const source = path.join(root, 'source')
    const target = path.join(root, 'target')
    const aside = path.join(root, `.target.cherry-relocation-${TASK_ID}-aside`)
    fs.mkdirSync(source)
    fs.writeFileSync(path.join(source, 'data.txt'), 'fresh')
    fs.mkdirSync(target)
    fs.writeFileSync(
      path.join(target, '.cherry-relocation-owner.json'),
      JSON.stringify({ kind: 'cherry-studio-user-data-relocation', taskId: TASK_ID })
    )
    fs.writeFileSync(path.join(target, 'stale-promoted.txt'), 'stale')
    fs.mkdirSync(aside)
    relocationState['app.userdata'] = source
    relocationState['temp.user_data_relocation'] = pending(source, target)

    const { runUserDataRelocation } = await loadDomain()
    await expect(runUserDataRelocation()).resolves.toBe('handled')

    expect(fs.existsSync(path.join(target, 'stale-promoted.txt'))).toBe(false)
    expect(fs.readFileSync(path.join(target, 'data.txt'), 'utf8')).toBe('fresh')
    expect(fs.existsSync(aside)).toBe(false)
    expectCommitted(target)
  })

  it('never deletes an unowned target found beside an interrupted aside', async () => {
    const root = makeRoot()
    const source = path.join(root, 'source')
    const target = path.join(root, 'target')
    const aside = path.join(root, `.target.cherry-relocation-${TASK_ID}-aside`)
    fs.mkdirSync(source)
    fs.mkdirSync(target)
    fs.mkdirSync(aside)
    fs.writeFileSync(path.join(target, 'existing.txt'), 'existing')
    fs.writeFileSync(path.join(target, 'new-after-crash.txt'), 'preserve')
    relocationState['app.userdata'] = source
    relocationState['temp.user_data_relocation'] = pending(source, target)

    const { runUserDataRelocation } = await loadDomain()
    await expect(runUserDataRelocation()).resolves.toBe('handled')

    expect(fs.readFileSync(path.join(target, 'new-after-crash.txt'), 'utf8')).toBe('preserve')
    expect(fs.existsSync(aside)).toBe(true)
    expectNotCommitted()
  })
})
