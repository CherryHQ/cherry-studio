import type { ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { createServer } from 'node:net'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'

import { Mutex } from 'async-mutex'
import { app, session } from 'electron'

import { application } from '@application'
import { resolveAcpLaunch } from '@main/ai/runtime/acp/acpLaunch'
import { BaseService, DependsOn, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import { getEnvironmentValue } from '@main/utils/env'
import { crossPlatformSpawn, terminateProcessTree, waitForProcessExit } from '@main/utils/processRunner'
import type { LocalAgentConfiguration } from '@shared/ai/localAgent'
import { LOCAL_AGENT_WEB_UI_IDS, type LocalAgentWebUiId, type ManagedToolStatusState } from '@shared/types/managedTool'

interface WebUiProcess {
  mutex: Mutex
  revision: number
  child?: ChildProcess
  startup?: AbortController
  status: ManagedToolStatusState
  authentication?: { origin: string; username: string; password: string }
}

@Injectable('LocalAgentWebUiService')
@ServicePhase(Phase.Background)
@DependsOn(['BinaryManager', 'LocalAgentInstallService'])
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
        (entry) => entry.child && entry.authentication?.origin === new URL(details.url).origin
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

  private publish(entry: WebUiProcess, status: ManagedToolStatusState) {
    entry.status = status
    application
      .get('CacheService')
      .setShared(
        'feature.local_agent.web_ui.status',
        Object.fromEntries([...this.processes].map(([id, process]) => [id, process.status]))
      )
    return status
  }

  async start(config: LocalAgentConfiguration): Promise<ManagedToolStatusState> {
    const id = LOCAL_AGENT_WEB_UI_IDS.find((id) => id === config.presetId)
    if (!id) throw new Error('Unsupported Web UI agent')
    let entry = this.processes.get(id)
    if (!entry) {
      entry = { mutex: new Mutex(), revision: 0, status: { status: 'stopped' } }
      this.processes.set(id, entry)
    }
    const instance = entry
    const revision = instance.revision
    return instance.mutex.runExclusive(async () => {
      if (this.closing || revision !== instance.revision) throw new Error('Web UI startup cancelled')
      if (instance.child && instance.status.status === 'running') return instance.status
      const abort = new AbortController()
      instance.startup = abort
      this.publish(instance, { status: 'starting' })
      try {
        await this.stopChild(instance)
        const launch = await resolveAcpLaunch(config, abort.signal)
        const port = await availablePort()
        abort.signal.throwIfAborted()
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
        const child = crossPlatformSpawn(launch.executable, args, {
          env,
          cwd: application.getPath('sys.home'),
          detached: process.platform !== 'win32',
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe']
        })
        instance.child = child
        const exited = () => {
          if (instance.child !== child) return
          instance.child = undefined
          instance.authentication = undefined
          abort.abort()
          this.publish(instance, { status: 'stopped' })
        }
        child.once('exit', exited)
        child.once('error', exited)
        if (id === 'kimi' && child.stdout) {
          createInterface({ input: child.stdout }).on('line', (line) => {
            const address = line.match(/http:\/\/127\.0\.0\.1:\d+\/#token=[a-zA-Z0-9._~%+-]+/)?.[0]
            if (address) url.href = address
          })
        } else child.stdout?.resume()
        child.stderr?.resume()
        const deadline = Date.now() + 30_000
        while (Date.now() < deadline) {
          abort.signal.throwIfAborted()
          const response = await fetch(url, {
            headers: instance.authentication
              ? { Authorization: basicAuthorization(instance.authentication) }
              : undefined,
            signal: AbortSignal.any([abort.signal, AbortSignal.timeout(1000)]),
            redirect: 'error'
          }).catch(() => undefined)
          if (response?.ok && response.headers.get('content-type')?.includes('text/html')) {
            await response.body?.cancel()
            if (id === 'kimi' && !url.hash) {
              await delay(100, undefined, { signal: abort.signal })
              continue
            }
            abort.signal.throwIfAborted()
            return this.publish(instance, { status: 'running', url: url.toString() })
          }
          await response?.body?.cancel()
          await delay(300, undefined, { signal: abort.signal })
        }
        throw new Error('Web UI startup timed out')
      } catch (error) {
        await this.stopChild(instance)
        this.publish(instance, { status: 'error' })
        throw error
      } finally {
        instance.startup = undefined
      }
    })
  }

  async openUrl(id: LocalAgentWebUiId): Promise<string> {
    const entry = this.processes.get(id)
    const url = entry?.status.status === 'running' ? entry.status.url : undefined
    if (!entry?.child || !url) throw new Error('Web UI is not running')
    const credentials = entry.authentication
    if (id !== 'opencode' || !credentials) return url
    // OpenCode 2.x's web app ignores Basic auth and signs in only through a single-use pairing link.
    const response = await fetch(new URL('/api/pair', credentials.origin), {
      method: 'POST',
      headers: { Authorization: basicAuthorization(credentials) },
      signal: AbortSignal.timeout(5000)
    }).catch(() => undefined)
    if (!response?.ok) {
      await response?.body?.cancel()
      return url
    }
    const { code } = ((await response.json().catch(() => undefined)) ?? {}) as { code?: unknown }
    return typeof code === 'string'
      ? new URL(`/auth/connect/${encodeURIComponent(code)}`, credentials.origin).href
      : url
  }

  async stop(id: LocalAgentWebUiId): Promise<void> {
    const entry = this.processes.get(id)
    if (!entry) return
    entry.revision++
    entry.startup?.abort()
    await entry.mutex.runExclusive(async () => {
      await this.stopChild(entry)
      this.publish(entry, { status: 'stopped' })
    })
  }

  private async stopChild(entry: WebUiProcess) {
    const child = entry.child
    if (!child) return
    if (process.platform === 'win32') {
      // Headless Windows console trees ignore non-forced taskkill /T, avoiding a 3s stall on every stop.
      await terminateProcessTree(child, true, 'Agent Web UI')
      if (!(await waitForProcessExit(child, 3000))) throw new Error('Web UI did not stop')
    } else {
      await terminateProcessTree(child, false, 'Agent Web UI')
      if (!(await waitForProcessExit(child, 3000))) {
        await terminateProcessTree(child, true, 'Agent Web UI')
        if (!(await waitForProcessExit(child, 1000))) throw new Error('Web UI did not stop')
      }
    }
    if (entry.child === child) entry.child = undefined
    entry.authentication = undefined
  }
}

function basicAuthorization({ username, password }: { username: string; password: string }) {
  return `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`
}

async function availablePort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
  if (!address || typeof address === 'string') throw new Error('Cannot allocate Web UI port')
  return address.port
}
