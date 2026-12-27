import { copyFile, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'

import sharp from 'sharp'
import { expect, it, type TestContext, vi } from 'vitest'

import { application } from '@application'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { AGENT_WORKSPACE_TYPE } from '@shared/data/api/schemas/agentWorkspaces'
import { AbsoluteFilePathSchema } from '@shared/types/file'

import * as files from '../iconFiles'
import * as discovery from '../resolveWorkspaceIcon'
import { WorkspaceIconCoordinator } from '../WorkspaceIconCoordinator'
import { workspaceIconDecoderService } from '../WorkspaceIconDecoderService'

vi.mock('@data/services/AgentWorkspaceService', () => ({ agentWorkspaceService: { getById: vi.fn() } }))
vi.mock('../workspaceIconAccess', () => ({
  watchWorkspaceIconDocument: () => () => {},
  workspaceIconAccess: () => 'editor'
}))

async function openWorkspace({ onTestFinished }: Pick<TestContext, 'onTestFinished'>, ids = ['red']) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'workspace-icons-')))
  const icons = new WorkspaceIconCoordinator()
  onTestFinished(async () => {
    icons.dispose()
    vi.restoreAllMocks()
    await rm(directory, { recursive: true, force: true, maxRetries: 3 })
  })
  const source = (id: string) => join(directory, id, 'build', 'icon.png')
  for (const id of ids) {
    await mkdir(join(directory, id, 'build'), { recursive: true })
    await sharp({ create: { width: 96, height: 96, channels: 4, background: id } })
      .png()
      .toFile(source(id))
  }
  vi.mocked(agentWorkspaceService.getById).mockImplementation((id) => ({
    id,
    path: AbsoluteFilePathSchema.parse(join(directory, id)),
    name: id,
    type: AGENT_WORKSPACE_TYPE.USER,
    icon: null,
    orderKey: id,
    createdAt: '2026-01-01',
    updatedAt: '2026-01-01'
  }))
  vi.spyOn(application, 'getPath').mockImplementation((key, filename = '') =>
    key === 'feature.agents.workspace_icon_cache' ? join(directory, 'Cache', 'icons', filename) : directory
  )
  const send = vi.mocked(application.get('IpcApiService').send).mockClear()
  const waitForChanges = async (count = 1) => {
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(count), { timeout: 4000 })
    send.mockClear()
  }
  const read = async () => (await icons.query('main', [{ workspaceId: ids[0], includeSource: true }]))[0]
  return { icons, source, file: source(ids[0]), waitForChanges, read }
}

it('shares discovery across windows, restores after restart and refreshes just one workspace', async (context) => {
  const ids = ['blue', 'green', 'red']
  const { icons, source, waitForChanges } = await openWorkspace(context, ids)
  const items = ids.map((workspaceId) => ({ workspaceId, includeSource: true }))
  const inspect = vi.spyOn(files, 'inspectIconRoot')
  const discover = vi.spyOn(discovery, 'resolveWorkspaceIcon')
  const decode = vi.spyOn(workspaceIconDecoderService, 'decodeIcon')
  const windows = ['main', 'route']
  await Promise.all(windows.map((id) => icons.query(id, items)))
  await waitForChanges(windows.length * ids.length)
  inspect.mockClear()
  const hot = await icons.query('main', items)
  for (const item of hot) {
    expect(item).toMatchObject({ status: 'found', source: 'build/icon.png' })
    expect(item.thumbnail).toMatch(/^data:image\/webp;base64,/)
  }
  expect(await icons.query('route', items)).toEqual(hot)
  expect(inspect.mock.calls.map(([path]) => basename(path)).sort()).toEqual([...ids, ...ids].sort())
  const thumbnails = hot.map((item) => item.thumbnail)
  expect(new Set(thumbnails).size).toBe(ids.length)
  expect(discover.mock.calls.map(([root]) => basename(root.path)).sort()).toEqual(ids)
  expect(decode).toHaveBeenCalledTimes(ids.length)

  // The source changes while the service is gone. Only a manual refresh should reveal the new pixels.
  icons.dispose()
  await copyFile(source('green'), source('blue'))
  discover.mockClear()
  const restarted = new WorkspaceIconCoordinator()
  context.onTestFinished(() => restarted.dispose())
  const thumbnailsAfterRestart = async () => (await restarted.query('main', items)).map((item) => item.thumbnail)
  await restarted.query('main', items)
  await waitForChanges(ids.length)
  expect(await thumbnailsAfterRestart()).toEqual(thumbnails)
  expect(discover).not.toHaveBeenCalled()

  await restarted.refresh('main', 'blue')
  await waitForChanges()
  expect(await thumbnailsAfterRestart()).toEqual([thumbnails[1], thumbnails[1], thumbnails[2]])
  expect(discover.mock.calls.map(([root]) => basename(root.path))).toEqual(['blue'])
})

it('allows pinning a project bitmap until its folder becomes a nested checkout', async (context) => {
  const { icons, file } = await openWorkspace(context)
  const discover = vi.spyOn(discovery, 'resolveWorkspaceIcon')
  const decode = vi.spyOn(workspaceIconDecoderService, 'decodeIcon')
  const target = { workspaceId: 'red', icon: 'project:build/icon.png' }
  expect(await icons.canPin('main', target)).toBe(true)
  await mkdir(join(file, '..', '.git'))
  expect(await icons.canPin('main', target)).toBe(false)
  expect(discover).not.toHaveBeenCalled()
  expect(decode).not.toHaveBeenCalled()
})

it.for(['found', 'missing'])('remembers a failed %s refresh after the last view leaves', async (initial, context) => {
  const { icons, file, waitForChanges, read } = await openWorkspace(context)
  if (initial === 'missing') await rm(file)
  vi.spyOn(Date, 'now').mockReturnValue(Date.now())
  const discover = vi.spyOn(discovery, 'resolveWorkspaceIcon')
  await read()
  await waitForChanges()
  expect((await read()).status).toBe(initial)

  discover.mockResolvedValueOnce({ status: 'incomplete' })
  await icons.refresh('main', 'red')
  await waitForChanges()
  icons.forget('main', ['red'])
  await read()
  await waitForChanges()
  expect((await read()).status).toBe('incomplete')
  expect(discover).toHaveBeenCalledTimes(2)
})

it.for(['missing', 'changed', 'refresh'])(
  'hides stale artwork after an incomplete scan (%s)',
  async (change, context) => {
    const { icons, file, waitForChanges, read } = await openWorkspace(context)
    await read()
    await waitForChanges()
    expect((await read()).source).toBe('build/icon.png')

    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 15 * 60_000)
    if (change === 'changed') await writeFile(file, 'changed')
    else await rm(file)
    vi.spyOn(discovery, 'resolveWorkspaceIcon').mockResolvedValue({ status: 'incomplete' })
    if (change === 'refresh') await icons.refresh('main', 'red')
    else await read()
    await waitForChanges()
    const stale = await read()
    expect(stale.status).toBe('incomplete')
    expect(stale.thumbnail).toBeUndefined()
    expect(stale.source).toBeUndefined()
  }
)
