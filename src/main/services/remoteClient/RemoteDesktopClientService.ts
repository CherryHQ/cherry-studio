import { randomUUID } from 'node:crypto'
import { hostname } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'

import { application } from '@application'
import { pairingQrSchema, type RemoteAuthorization } from '@cherrystudio/remote-protocol'
import { type AgentParams, type CommandReceipt, encodeAgentCommand } from '@cherrystudio/remote-protocol/agent'
import { BaseService, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import type { DesktopProfile, RemoteDesktopEventSchemas } from '@shared/ipc/schemas/remoteDesktop'
import type { InputFor } from '@shared/ipc/types'

import { ClientStore, pendingCommand, type PendingCommand, type Profile } from './clientStore'
import { RemoteAgentClient } from './remoteAgentClient'
import { dial } from './remoteDialer'
import { RemoteSessionClient } from './remoteSessionClient'

type Link = {
  controller: AbortController
  agent?: RemoteAgentClient
  grantId?: string
  suggestions?: Profile['endpoints']
  status: DesktopProfile['status']
  timer?: NodeJS.Timeout
  attempts: number
}
type View = InputFor<'remote_desktop.session_subscribe'>
type Token = { accessToken: string; expiresAt: string; authorization: RemoteAuthorization }
function stop(link: Link) {
  link.controller.abort()
  clearTimeout(link.timer)
  link.agent?.rpc.close()
}
function newLink(): Link {
  return { controller: new AbortController(), attempts: 0, status: 'connecting' }
}

@Injectable('RemoteDesktopClientService')
@ServicePhase(Phase.WhenReady)
export class RemoteDesktopClientService extends BaseService {
  private store = new ClientStore()
  private links = new Map<string, Link>()
  private pairing?: Link
  private inFlight = new Map<string, { body: Buffer; result: Promise<CommandReceipt> }>()
  private views = new Map<string, { input: View; sender: string; cleanup: () => void; resume: () => Promise<void> }>()
  private changed() {
    application.get('IpcApiService').broadcast('remote_desktop.status_changed', undefined)
  }
  async list(): Promise<DesktopProfile[]> {
    const { profiles } = await this.store.load()
    return profiles.map(({ connectionId, name }) => {
      const link = this.links.get(connectionId)
      const hello = link?.agent?.rpc.hello
      return {
        connectionId,
        name,
        status: link?.status ?? 'offline',
        models: !!hello?.agentSessionModelSelection,
        uploads: !!hello?.agentUploadsVersion
      }
    })
  }
  async rename(id: string, name: string) {
    await this.store.update((rows) => {
      const row = rows.find((p) => p.connectionId === id)
      if (row) row.name = name
    })
    this.changed()
  }
  async remove(id: string) {
    this.disconnect(id)
    await this.store.update((rows) => {
      const index = rows.findIndex((p) => p.connectionId === id)
      if (index >= 0) rows.splice(index, 1)
    })
    this.disconnect(id)
  }
  disconnect(id: string) {
    const link = this.links.get(id)
    this.links.delete(id)
    if (link) stop(link)
    this.changed()
  }
  cancel() {
    if (this.pairing) stop(this.pairing)
    this.pairing = undefined
  }
  async pair({ code, deviceName }: InputFor<'remote_desktop.pair_start'>) {
    let payload: unknown
    try {
      payload = JSON.parse(code)
    } catch {
      throw new Error('Invalid invitation')
    }
    const parsed = pairingQrSchema.safeParse(payload)
    if (!parsed.success || !parsed.data.protocolVersions.includes(1) || this.pairing)
      throw new Error('Invalid invitation')
    const qr = parsed.data
    const link = newLink()
    this.pairing = link
    const signal = link.controller.signal
    try {
      const { identity, profiles } = await this.store.load()
      const target = {
        desktopIdentity: qr.desktopIdentity,
        endpoints: qr.v === 2 ? qr.ips.map((host) => ({ host, port: qr.port, security: 'ws' as const })) : qr.endpoints,
        relay: qr.v === 4 ? qr.relay : undefined
      }
      const id = profiles.find((row) => row.desktopIdentity === qr.desktopIdentity)?.connectionId ?? randomUUID()
      const { channel, transport } = await dial(target, identity, signal)
      const rpc = new RemoteSessionClient(channel, (error) => this.lost(id, link, error))
      link.agent = new RemoteAgentClient(rpc)
      signal.throwIfAborted()
      await rpc.start()
      const claim = await rpc.request('pairing.claim', {
        invitationId: qr.invitationId,
        invitationSecret: qr.invitationSecret,
        deviceName: deviceName || hostname().slice(0, 64),
        platform: 'desktop',
        capabilities: ['agent']
      })
      const poll = async (): Promise<RemoteDesktopEventSchemas['remote_desktop.pairing_updated']> => {
        while (Date.now() < Date.parse(claim.expiresAt)) {
          await delay(1000, undefined, { signal })
          const result = await rpc.request('pairing.get', { claimId: claim.claimId })
          if (result.status === 'pending') continue
          if (result.status !== 'approved') return result.status
          signal.throwIfAborted()
          const now = new Date().toISOString()
          const profile = {
            ...target,
            connectionId: id,
            name: qr.name,
            deviceId: result.deviceId,
            pending: [],
            grantId: result.authorization.grants.find((g) => g.domain === 'agent')?.grantId,
            accessToken: result.accessToken,
            expiresAt: result.expiresAt,
            createdAt: now,
            lastConnectedAt: now,
            lastTransport: transport
          }
          if (!result.authorization.grants.some((g) => g.domain === 'agent')) return 'failed'
          await this.store.update((rows) => {
            signal.throwIfAborted()
            const existing = rows.find((row) => row.connectionId === id)
            if (existing) Object.assign(existing, profile, { name: existing.name })
            else rows.push(profile)
          })
          signal.throwIfAborted()
          this.disconnect(id)
          this.links.set(id, link)
          await this.ready(id, link, transport, result)
          return 'approved'
        }
        return 'expired'
      }
      void poll()
        .catch(() => 'failed' as const)
        .then((status) => {
          if (this.pairing !== link) return
          this.pairing = undefined
          if (status !== 'approved') stop(link)
          application.get('IpcApiService').broadcast('remote_desktop.pairing_updated', status)
        })
      return {
        claimId: claim.claimId,
        verificationCode: claim.verificationCode,
        expiresAt: claim.expiresAt,
        hostName: qr.name
      }
    } catch {
      if (this.pairing === link) this.cancel()
      else stop(link)
      throw new Error('Pairing failed')
    }
  }
  connect(id: string) {
    const previous = this.links.get(id)
    if (previous?.agent && !previous.agent.rpc.closed) return
    if (previous) stop(previous)
    const link = newLink()
    this.links.set(id, link)
    this.changed()
    void this.open(id, link).catch((error) => this.lost(id, link, error))
  }
  private async open(id: string, link: Link) {
    const { identity, profiles } = await this.store.load()
    const row = profiles.find((p) => p.connectionId === id)
    const signal = link.controller.signal
    signal.throwIfAborted()
    if (!row) {
      this.disconnect(id)
      return
    }
    const { channel, transport } = await dial(
      { ...row, endpoints: [...row.endpoints, ...(link.suggestions ?? [])] },
      identity,
      signal
    )
    const rpc = new RemoteSessionClient(channel, (error) => this.lost(id, link, error))
    link.agent = new RemoteAgentClient(rpc)
    if (signal.aborted) {
      rpc.close()
      return
    }
    await rpc.start()
    const token = await rpc.request('connection.authenticate', { deviceId: row.deviceId })
    await this.ready(id, link, transport, token)
    // Active callers reconcile their own commands. Never replay an unattended mutation.
    if (row.grantId && row.grantId === link.grantId && row.pending?.length) {
      for (const item of row.pending) {
        if (signal.aborted || link.grantId !== row.grantId) break
        const { commandId } = item.params
        const key = JSON.stringify([id, row.grantId, commandId])
        if (this.inFlight.has(key)) continue
        try {
          await this.receipt(id, commandId)
        } catch (error) {
          if (error instanceof Error && error.message === 'NOT_FOUND' && !this.inFlight.has(key))
            await this.forget(id, row.grantId, commandId)
        }
      }
    }
  }
  private lost(id: string, link: Link, error: Error) {
    if (this.links.get(id) !== link || link.controller.signal.aborted) return
    stop(link)
    link.agent = undefined
    const denied = ['GRANT_REVOKED', 'UNAUTHENTICATED', 'FORBIDDEN'].includes(error.message)
    link.status = denied ? 'reauth' : 'offline'
    if (!denied && link.attempts < 6) {
      link.status = 'connecting'
      link.timer = setTimeout(
        () => {
          const next = newLink()
          next.suggestions = link.suggestions
          next.attempts = link.attempts + 1
          this.links.set(id, next)
          void this.open(id, next).catch((e) => this.lost(id, next, e))
        },
        Math.min(30000, 1000 * 2 ** link.attempts)
      )
    }
    this.changed()
  }
  private async ready(id: string, link: Link, transport: Profile['lastTransport'], token: Token) {
    const agent = link.agent
    if (!agent || agent.rpc.closed || link.controller.signal.aborted) return
    const refresh = async (current: Token) => {
      const grantId = current.authorization.grants.find((g) => g.domain === 'agent')?.grantId
      if (!grantId) throw new Error('FORBIDDEN')
      const snapshot = agent.rpc.hello?.connectionEndpointsVersion
        ? await agent.rpc.request('connection.endpoints', { domain: 'agent' }).catch(() => undefined)
        : undefined
      await this.store.update((rows) => {
        link.controller.signal.throwIfAborted()
        const row = rows.find((p) => p.connectionId === id)
        if (!row) return
        if (row.grantId !== grantId) row.pending = []
        Object.assign(row, {
          grantId,
          accessToken: current.accessToken,
          expiresAt: current.expiresAt,
          lastConnectedAt: new Date().toISOString(),
          lastTransport: transport
        })
        if (snapshot?.desktopIdentity === row.desktopIdentity) {
          link.suggestions = snapshot.endpoints
          if (snapshot.relay === null) delete row.relay
          else if (snapshot.relay !== undefined) row.relay = snapshot.relay
        }
      })
      link.grantId = grantId
      if (!link.controller.signal.aborted)
        link.timer = setTimeout(
          () => {
            void agent.rpc
              .request('connection.refresh', {})
              .then(refresh)
              .catch((error) => agent.rpc.close(error))
          },
          Math.max(1000, Date.parse(current.expiresAt) - Date.now() - 60000)
        )
    }
    await refresh(token)
    if (link.controller.signal.aborted) return
    link.attempts = 0
    if (agent.rpc.hello?.agentFailureVersion !== 1) {
      link.status = 'incompatible'
      this.changed()
      stop(link)
      return
    }
    link.status = transport
    this.changed()
    for (const view of this.views.values()) if (view.input.connectionId === id) void view.resume().catch(() => {})
  }
  agent(id: string) {
    const link = this.links.get(id)
    if (link?.status === 'incompatible') throw new Error('Incompatible desktop: agentFailureVersion 1 required')
    if (!link?.agent || link.status === 'connecting') throw new Error('Offline')
    return link.agent
  }
  private forget(id: string, grantId: string, commandId: string) {
    return this.store.update((rows) => {
      const row = rows.find((p) => p.connectionId === id && p.grantId === grantId)
      if (row) row.pending = row.pending?.filter((item) => item.params.commandId !== commandId)
    })
  }
  private async settle(id: string, grantId: string, receipt: CommandReceipt) {
    if (receipt.status !== 'accepted') await this.forget(id, grantId, receipt.commandId)
    return receipt
  }
  async receipt(id: string, commandId: string) {
    const { rpc } = this.agent(id)
    const grantId = this.links.get(id)!.grantId!
    const result = await rpc.request('agent.commands.get', { commandId })
    if (result.commandId !== commandId) throw new Error('Unexpected command receipt')
    return this.settle(id, grantId, result)
  }
  async command<M extends PendingCommand['method']>(id: string, method: M, params: AgentParams<M>) {
    const { rpc } = this.agent(id)
    const grantId = this.links.get(id)!.grantId!
    // Match the JSON wire body, which omits undefined optional fields.
    const command = pendingCommand.parse({
      method,
      params: Object.fromEntries(Object.entries(params).filter(([, value]) => value !== undefined))
    })
    const body = Buffer.from(encodeAgentCommand(command.method, command.params))
    const key = JSON.stringify([id, grantId, params.commandId])
    const active = this.inFlight.get(key)
    if (active) {
      if (!body.equals(active.body)) throw new Error('IDEMPOTENCY_CONFLICT')
      return active.result
    }
    const result = this.dispatch(id, grantId, command, body, rpc)
    this.inFlight.set(key, { body, result })
    try {
      return await result
    } finally {
      this.inFlight.delete(key)
    }
  }
  private async dispatch(id: string, grantId: string, command: PendingCommand, body: Buffer, rpc: RemoteSessionClient) {
    const { method, params } = command
    const { commandId } = params
    let saved = false
    await this.store.update((rows) => {
      const row = rows.find((p) => p.connectionId === id && p.grantId === grantId)
      if (!row) throw new Error('Authorization changed')
      const existing = row.pending?.find((item) => item.params.commandId === commandId)
      if (existing) {
        if (!body.equals(encodeAgentCommand(existing.method, existing.params))) throw new Error('IDEMPOTENCY_CONFLICT')
        saved = true
      } else row.pending = [...(row.pending ?? []), command]
    })
    const current = () => {
      if (this.links.get(id)?.grantId !== grantId) throw new Error('Authorization changed')
      return this.agent(id).rpc
    }
    const submit = async () => {
      const client = current()
      const result = await client.request(method, params).catch(async (error) => {
        if (!client.closed) await this.forget(id, grantId, commandId)
        throw error
      })
      if (result.commandId !== commandId || result.method !== method) throw new Error('Unexpected command receipt')
      return this.settle(id, grantId, result)
    }
    if (!saved) {
      try {
        const result = await submit()
        if (result.status !== 'accepted') return result
      } catch (error) {
        if (!rpc.closed) throw error
      }
    }
    // Keep the IPC caller attached across the link's bounded reconnect cycle.
    while (this.links.get(id)?.status === 'connecting') await delay(100)
    try {
      for (let attempt = 0; ; attempt++) {
        current()
        const receipt = await this.receipt(id, commandId)
        if (receipt.status !== 'accepted' || attempt === 10) return receipt
        await delay(500)
      }
    } catch (error) {
      if (!(error instanceof Error) || error.message !== 'NOT_FOUND') throw error
      if (!saved && method !== 'agent.sessions.create' && method !== 'agent.messages.send') {
        await this.forget(id, grantId, commandId)
        throw error
      }
      return submit()
    }
  }
  async subscribe(input: View, sender: string | null) {
    const win = sender && application.get('WindowManager').getWindow(sender)
    if (!sender || !win || this.views.has(input.viewId)) throw new Error('Invalid view')
    let controller = new AbortController()
    const close = () => this.unsubscribe(input.viewId, sender)
    const windows = application.get('WindowManager')
    const release = ({ id }: { id: string }) => {
      if (sender === id) close()
    }
    const reset = windows.onWindowRendererReset(release)
    const pool = windows.onWindowReleasedToPool(release)
    const cleanup = () => {
      controller.abort()
      win.removeListener('closed', close)
      reset.dispose()
      pool.dispose()
    }
    const resume = () => {
      controller.abort()
      controller = new AbortController()
      const { signal } = controller
      return this.agent(input.connectionId).subscribe(input.sessionId, signal, (projection, checkpoint) => {
        if (!signal.aborted)
          application
            .get('IpcApiService')
            .send(sender, 'remote_desktop.session_updated', { ...input, projection, checkpoint })
      })
    }
    win.once('closed', close)
    this.views.set(input.viewId, { sender, input, cleanup, resume })
    try {
      await resume()
    } catch (error) {
      close()
      throw error
    }
  }
  unsubscribe(viewId: string, sender: string | null) {
    const view = this.views.get(viewId)
    if (view && view.sender === sender) {
      view.cleanup()
      this.views.delete(viewId)
    }
  }
  protected async onStop() {
    this.cancel()
    for (const view of this.views.values()) view.cleanup()
    this.views.clear()
    for (const link of this.links.values()) stop(link)
    this.links.clear()
    await this.store.flush()
  }
}
