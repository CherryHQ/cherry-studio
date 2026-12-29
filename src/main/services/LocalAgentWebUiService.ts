import { randomBytes } from 'node:crypto'

import { app, session } from 'electron'

import { application } from '@application'
import { resolveAcpLaunch } from '@main/ai/runtime/acp/acpLaunch'
import { BaseService, DependsOn, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import { getEnvironmentValue } from '@main/utils/env'
import type { LocalAgentConfiguration } from '@shared/ai/localAgent'
import { LOCAL_AGENT_WEB_UI_IDS, type LocalAgentWebUiId, type ManagedToolStatusState } from '@shared/types/managedTool'

import { availableWebPort, LocalWebProcess, pollWebPage, readWebUrl } from './process'

interface WebUiProcess {
  agentId?: string
  web: LocalWebProcess
  status: ManagedToolStatusState
  authentication?: { origin: string; username: string; password: string }
}

@Injectable('LocalAgentWebUiService')
@ServicePhase(Phase.Background)
@DependsOn(['BinaryManager', 'LocalAgentInstallService', 'ProcessManager'])
export class LocalAgentWebUiService extends BaseService {
  private readonly processes = new Map<LocalAgentWebUiId, WebUiProcess>()
  private closing = false

  protected onInit() {
    this.closing = false
    const login = (
      event: Electron.Event,
      contents: Electron.WebContents | null,
      details: Electron.AuthenticationResponseDetails,
      authInfo: Electron.AuthInfo,
      callback: (username?: string, password?: string) => void
    ) => {
      if (authInfo.isProxy || authInfo.scheme.toLowerCase() !== 'basic') return
      if (contents?.getType() !== 'webview' || contents.session !== session.fromPartition('persist:webview')) return
      const credentials = [...this.processes.values()].find(
        (entry) => entry.web.child && entry.authentication?.origin === new URL(details.url).origin
      )?.authentication
      if (!credentials) return
      event.preventDefault()
      callback(credentials.username, credentials.password)
    }
    app.on('login', login)
    this.registerDisposable(() => app.removeListener('login', login))
  }

  protected async onStop() {
    this.closing = true
    await Promise.all([...this.processes.keys()].map((id) => this.stop(id)))
  }

  isRunning(id: LocalAgentWebUiId): boolean {
    const entry = this.processes.get(id)
    return Boolean(
      entry?.web.child ||
      entry?.web.starting ||
      entry?.status.status === 'starting' ||
      entry?.status.status === 'running'
    )
  }

  private publish(entry: WebUiProcess, status: ManagedToolStatusState) {
    entry.status = status
    application
      .get('CacheService')
      .setShared(
        'feature.local_agent.web_ui.status',
        Object.fromEntries(
          [...this.processes].map(([id, process]) => [id, { status: process.status.status, agentId: process.agentId }])
        )
      )
    return status
  }

  async start(config: LocalAgentConfiguration, agentId?: string): Promise<ManagedToolStatusState> {
    const id = LOCAL_AGENT_WEB_UI_IDS.find((id) => id === config.presetId)
    if (!id) throw new Error('Unsupported Web UI agent')
    if (this.closing) throw new Error('Web UI startup cancelled')
    const instance: WebUiProcess = this.processes.get(id) ?? {
      web: new LocalWebProcess(`local-agent-web-ui:${id}`, 'Web UI'),
      status: { status: 'stopped' }
    }
    if (this.isRunning(id) && instance.agentId !== agentId) throw new Error('Web UI belongs to another agent')
    instance.agentId = agentId
    this.processes.set(id, instance)
    return instance.web.runStart(async (signal) => {
      if (instance.web.child && instance.status.status === 'running') return instance.status
      this.publish(instance, { status: 'starting' })
      try {
        await instance.web.stopChild()
        const launch = await resolveAcpLaunch(config, signal)
        const port = await availableWebPort()
        const url = new URL(`http://127.0.0.1:${port}/`)
        if (id === 'kilo') url.pathname = '/console'
        const env = { ...launch.env }
        const args =
          id === 'kimi'
            ? ['web', '--host', '127.0.0.1', '--port', String(port), '--no-open']
            : ['serve', '--hostname', '127.0.0.1', '--port', String(port)]
        if (id === 'qwen') {
          env.QWEN_SERVER_TOKEN = randomBytes(24).toString('base64url')
          url.hash = `token=${env.QWEN_SERVER_TOKEN}`
        }
        instance.authentication = undefined
        if (id === 'opencode' || id === 'kilo') {
          const prefix = id.toUpperCase()
          const passwordKey = `${prefix}_SERVER_PASSWORD`
          // Older serve builds run unauthenticated without a password; Cherry must also know it to sign the page in.
          const password =
            getEnvironmentValue(env, passwordKey) || (env[passwordKey] = randomBytes(24).toString('base64url'))
          const username = getEnvironmentValue(env, `${prefix}_SERVER_USERNAME`) || id
          instance.authentication = { origin: url.origin, username, password }
          if (id === 'kilo') {
            // Kilo Console sends its own Basic header (default kilo:kilo) built from the `server` URL's userinfo.
            const server = new URL(url.origin)
            server.username = username
            server.password = password
            url.searchParams.set('server', server.href)
          }
        }
        const authentication = instance.authentication
        const address = await instance.web.launch(signal, {
          command: launch.executable,
          args,
          env,
          cwd: application.getPath('sys.home'),
          ready: async (child, probe) => {
            if (id === 'kimi') {
              url.href = await readWebUrl(
                child,
                probe,
                (output) => output.match(/http:\/\/127\.0\.0\.1:\d+\/#token=[a-zA-Z0-9._~%+-]+/)?.[0]
              )
            }
            return pollWebPage(probe, async () => {
              const response = await fetch(url, {
                headers: authentication ? { Authorization: basicAuthorization(authentication) } : undefined,
                signal: AbortSignal.any([probe, AbortSignal.timeout(1000)]),
                redirect: 'error'
              }).catch(() => undefined)
              await response?.body?.cancel()
              if (response?.ok && response.headers.get('content-type')?.includes('text/html')) return url.toString()
              return undefined
            })
          },
          onExit: () => {
            instance.authentication = undefined
            this.publish(instance, { status: 'stopped' })
          }
        })
        return this.publish(instance, { status: 'running', url: address })
      } catch (error) {
        if (!instance.web.child) instance.authentication = undefined
        this.publish(instance, { status: 'error' })
        throw error
      }
    })
  }

  async openUrl(id: LocalAgentWebUiId, agentId?: string): Promise<string> {
    const entry = this.processes.get(id)
    const url = entry?.status.status === 'running' ? entry.status.url : undefined
    if (!entry?.web.child || entry.agentId !== agentId || !url) throw new Error('Web UI is not running')
    const credentials = entry.authentication
    if (id !== 'opencode' || !credentials) return url
    // OpenCode 2.x's web app ignores Basic auth and signs in only through a single-use pairing link.
    const response = await fetch(new URL('/api/pair', credentials.origin), {
      method: 'POST',
      headers: { Authorization: basicAuthorization(credentials) },
      signal: AbortSignal.timeout(5000)
    }).catch(() => undefined)
    if (!response?.ok) await response?.body?.cancel()
    const { code } = (response?.ok ? await response.json().catch(() => undefined) : undefined) ?? {}
    if (!entry.web.child || entry.authentication !== credentials) throw new Error('Web UI is not running')
    return typeof code === 'string'
      ? new URL(`/auth/connect/${encodeURIComponent(code)}`, credentials.origin).href
      : url
  }

  async stopForAgent(agentId: string): Promise<void> {
    for (const [id, entry] of this.processes) {
      if (entry.agentId === agentId) await this.stop(id)
    }
  }

  async stop(id: LocalAgentWebUiId, agentId?: string): Promise<void> {
    const entry = this.processes.get(id)
    if (!entry || (agentId !== undefined && entry.agentId !== agentId)) return
    await entry.web.runStop(async () => {
      await entry.web.stopChild()
      entry.authentication = undefined
      this.publish(entry, { status: 'stopped' })
    })
  }
}

function basicAuthorization({ username, password }: { username: string; password: string }) {
  return `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`
}
