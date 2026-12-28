import { randomUUID } from 'node:crypto'
import { readFile, rename, rm, writeFile } from 'node:fs/promises'

import { safeStorage } from 'electron'
import * as z from 'zod'

import { application } from '@application'
import { directEndpointSchema, relayEndpointSchema } from '@cherrystudio/remote-protocol'
import { createDeviceIdentity, deviceIdentityId } from '@cherrystudio/remote-transport'

const profile = z.object({
  connectionId: z.uuid(),
  name: z.string(),
  desktopIdentity: z.string(),
  deviceId: z.string(),
  accessToken: z.string(),
  expiresAt: z.string(),
  endpoints: z.array(directEndpointSchema),
  relay: relayEndpointSchema.optional(),
  createdAt: z.string(),
  lastConnectedAt: z.string(),
  lastTransport: z.enum(['direct', 'relay'])
})
export type Profile = z.infer<typeof profile>
const store = z.object({ identity: z.string(), profiles: z.array(profile) })
type State = z.infer<typeof store>

export class ClientStore {
  private sealed = false
  private state?: Promise<State>
  private writes = Promise.resolve()
  private get file() {
    return application.getPath('feature.remote_client.store_file')
  }
  async load() {
    return (this.state ??= this.read().catch(() => {
      this.state = undefined
      throw new Error('Cannot read desktop credentials')
    }))
  }
  private async read(): Promise<State> {
    let raw: string
    try {
      raw = await readFile(this.file, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      const initial = { identity: Buffer.from(await createDeviceIdentity()).toString('base64'), profiles: [] }
      await this.save(initial)
      return initial
    }
    const envelope = JSON.parse(raw)
    this.sealed = !!envelope.sealed
    const data = store.parse(
      envelope.sealed
        ? JSON.parse((await safeStorage.decryptStringAsync(Buffer.from(envelope.sealed, 'base64'))).result)
        : envelope
    )
    deviceIdentityId(Buffer.from(data.identity, 'base64'))
    return data
  }
  private async save(data: State) {
    let raw = JSON.stringify(store.parse(data))
    const protectedStore =
      process.platform === 'linux'
        ? safeStorage.isEncryptionAvailable() && safeStorage.getSelectedStorageBackend() !== 'basic_text'
        : await safeStorage.isAsyncEncryptionAvailable()
    if (this.sealed && !protectedStore) throw new Error('Keychain unavailable')
    if (protectedStore) {
      const encrypted = await safeStorage.encryptStringAsync(raw)
      if (process.platform === 'linux' && encrypted.subarray(0, 3).toString() !== 'v11')
        throw new Error('Keychain unavailable')
      raw = JSON.stringify({ sealed: encrypted.toString('base64') })
    }
    const tmp = this.file + '.' + randomUUID()
    try {
      await writeFile(tmp, raw, { mode: 0o600, flag: 'wx' })
      await rename(tmp, this.file)
      this.sealed = protectedStore
    } finally {
      await rm(tmp, { force: true })
    }
  }
  update(change: (profiles: Profile[]) => void) {
    const write = this.writes.then(async () => {
      const current = await this.load()
      const next = { identity: current.identity, profiles: current.profiles.map((row) => ({ ...row })) }
      change(next.profiles)
      await this.save(next)
      current.profiles = next.profiles
    })
    this.writes = write.catch(() => {})
    return write
  }
  flush() {
    return this.writes
  }
}
