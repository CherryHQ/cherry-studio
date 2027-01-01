import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, realpath } from 'node:fs/promises'
import { join } from 'node:path'

import { app } from 'electron'
import * as z from 'zod'

import { application } from '@application'
import { getNormalizedExecutablePath } from '@main/core/preboot/userDataLocation'
import { bootConfigService } from '@main/data/bootConfig'
import { atomicWriteFile } from '@main/utils/file'
import type { SyncProfileSelection } from '@shared/ipc/schemas/preferenceSync'
import { AbsoluteFilePathSchema } from '@shared/types/file'
import { Sequencer } from '@shared/utils/async'

import { requestUserDataRelocation } from './request'
import { assertRelocationPaths } from './validation'

const profile = z.strictObject({
  id: z.uuid(),
  name: z.string().nullable(),
  path: AbsoluteFilePathSchema
})
const changes = new Sequencer()

function profileRegistry(): string {
  const executable = createHash('sha256').update(getNormalizedExecutablePath()).digest('hex')
  return application.getPath('feature.preference_sync.profile_registry', executable)
}

async function savedProfiles(directory: string) {
  let files: string[]
  try {
    files = await readdir(directory)
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return []
    throw error
  }
  const descriptors = files.filter((file) => file.endsWith('.json') && z.uuid().safeParse(file.slice(0, -5)).success)
  return Promise.all(
    descriptors.map(async (file) => {
      const entry = profile.parse(JSON.parse(await readFile(join(directory, file), 'utf8')))
      if (file !== entry.id + '.json') throw new Error('Local data profile identifier changed')
      return entry
    })
  )
}

async function recordProfile(directory: string, entry: z.output<typeof profile>): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 })
  await atomicWriteFile(AbsoluteFilePathSchema.parse(join(directory, entry.id + '.json')), JSON.stringify(entry), {
    mode: 0o600
  })
}

export async function listSyncProfiles() {
  if (!app.isPackaged) return { available: false, profiles: [] }
  const current = await realpath(application.getPath('app.userdata'))
  const entries = await savedProfiles(profileRegistry())
  const listed = entries.map(({ id, name, path }) => ({ id, name, current: path === current }))
  return { available: true, profiles: listed }
}

export function switchSyncProfile(selection: SyncProfileSelection): Promise<void> {
  return changes.queue(async () => {
    if (!app.isPackaged) throw new Error('Local data profile switching requires an installed app')
    if (bootConfigService.get('temp.user_data_relocation')) throw new Error('Another data location change is pending')

    const current = await realpath(application.getPath('app.userdata'))
    const directory = profileRegistry()
    const entries = await savedProfiles(directory)
    let destination: string
    if (selection.mode === 'create') {
      const id = randomUUID()
      const root = application.getPath('feature.preference_sync.profile_root')
      const target = join(root, id)
      assertRelocationPaths(current, target)
      await mkdir(root, { recursive: true, mode: 0o700 })
      await mkdir(target, { mode: 0o700 })
      destination = await realpath(target)
      await recordProfile(directory, profile.parse({ id, name: selection.name, path: destination }))
    } else {
      const entry = entries.find(({ id }) => id === selection.id)
      if (!entry || (await realpath(entry.path)) !== entry.path)
        throw new Error('Selected local data profile is unavailable')
      destination = entry.path
    }
    if (!entries.some((entry) => entry.path === current)) {
      await recordProfile(directory, profile.parse({ id: randomUUID(), name: null, path: current }))
    }

    if (bootConfigService.get('temp.user_data_relocation')) throw new Error('Another data location change is pending')
    requestUserDataRelocation(destination, false)
    try {
      await application.shutdown()
    } finally {
      application.relaunch()
    }
  })
}
