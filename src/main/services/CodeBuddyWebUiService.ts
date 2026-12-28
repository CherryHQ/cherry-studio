import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { MIMEType } from 'node:util'

import { application } from '@application'
import { codeBuddyPreset, codeBuddyWebUi } from '@cherrystudio/agent-runtime-codebuddy-acp'
import { resolveAcpLaunch } from '@main/ai/runtime/acp/acpLaunch'
import { BaseService, DependsOn, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import { decodeRemoteText } from '@main/utils/decodeRemoteText'
import type { LocalAgentConfiguration } from '@shared/ai/localAgent'
import type { CodeBuddyWebUiStatus } from '@shared/types/managedTool'

import { availableWebPort, LocalWebProcess, pollWebPage } from './process'

@Injectable('CodeBuddyWebUiService')
@ServicePhase(Phase.Background)
@DependsOn(['BinaryManager', 'LocalAgentInstallService', 'ProcessManager'])
export class CodeBuddyWebUiService extends BaseService {
  private readonly web = new LocalWebProcess('codebuddy-web-ui', 'CodeBuddy Web UI')
  private agentId?: string
  private snapshot: CodeBuddyWebUiStatus = { status: 'stopped', owned: false }

  protected onInit() {
    this.web.closing = false
    this.publish({ status: 'stopped', owned: false })
  }

  protected async onStop() {
    this.web.closing = true
    await this.stop()
  }

  private publish(state: CodeBuddyWebUiStatus) {
    this.snapshot = this.agentId && state.status !== 'stopped' ? { ...state, agentId: this.agentId } : state
    application.get('CacheService').setShared('feature.codebuddy.web_ui.status', {
      status: state.status,
      owned: state.owned,
      agentId: this.snapshot.agentId
    })
    return this.snapshot
  }

  isRunning(): boolean {
    return Boolean(
      this.web.child || this.web.starting || this.snapshot.status === 'starting' || this.snapshot.status === 'running'
    )
  }

  async getStatus(agentId?: string): Promise<CodeBuddyWebUiStatus> {
    return this.web.mutex.runExclusive(async () => {
      if (this.isRunning() && this.agentId !== agentId) return { status: 'stopped' as const, owned: false }
      if (this.web.child) return this.snapshot
      this.agentId = agentId
      const url = await this.discover()
      if (this.agentId !== agentId) return { status: 'stopped' as const, owned: false }
      return this.publish({ status: url ? 'running' : 'stopped', owned: false, url })
    })
  }

  async start(config: LocalAgentConfiguration, agentId?: string): Promise<CodeBuddyWebUiStatus> {
    if (config.presetId !== codeBuddyPreset.id) throw new Error('Unsupported Web UI agent')
    if (this.isRunning() && this.agentId !== agentId) throw new Error('Web UI belongs to another agent')
    this.agentId = agentId
    return this.web.runStart(async (signal) => {
      if (this.web.child && this.snapshot.status === 'running') return this.snapshot
      await this.web.stopChild()
      try {
        const existing = await this.discover(signal)
        signal.throwIfAborted()
        if (existing) return this.publish({ status: 'running', owned: false, url: existing })
        this.publish({ status: 'starting', owned: true })
        const launch = await resolveAcpLaunch(config, signal)
        const port = await availableWebPort()
        const password = randomBytes(24).toString('base64url')
        const { url, args, env } = codeBuddyWebUi.launch(port, password, config.nativeModel)
        const origin = new URL(url).origin
        await this.web.launch(signal, {
          command: launch.executable,
          args,
          env: { ...launch.env, ...env },
          cwd: application.getPath('sys.home'),
          ready: (_, probe) =>
            pollWebPage(probe, async () => ((await isCodeBuddyWebUi(origin, probe)) ? url : undefined)),
          onExit: () => this.publish({ status: 'stopped', owned: false })
        })
        return this.publish({ status: 'running', owned: true, url })
      } catch (error) {
        this.publish({ status: 'error', owned: !!this.web.child })
        throw error
      }
    })
  }

  async openUrl(agentId?: string): Promise<string> {
    if (this.agentId !== agentId || this.snapshot.status !== 'running' || !this.snapshot.url)
      throw new Error('Web UI is not running')
    return this.snapshot.url
  }

  async stopForAgent(agentId?: string): Promise<void> {
    if (this.agentId !== agentId) return
    await this.stop(agentId)
  }

  async stop(agentId?: string): Promise<void> {
    if (agentId !== undefined && this.agentId !== agentId) return
    await this.web.runStop(async () => {
      await this.web.stopChild()
      this.publish({ status: 'stopped', owned: false })
    })
  }

  private async discover(signal?: AbortSignal): Promise<string | undefined> {
    try {
      const record = JSON.parse(await readFile(application.getPath('external.codebuddy.web_ui_ports.file'), 'utf8'))
      for (const url of codeBuddyWebUi.addresses(record)) {
        signal?.throwIfAborted()
        if (await isCodeBuddyWebUi(url, signal)) return url
      }
    } catch (error) {
      if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    return undefined
  }
}

function isHtmlContentType(contentType: string | null): boolean {
  if (!contentType) return false
  try {
    return new MIMEType(contentType).essence === 'text/html'
  } catch {
    return false
  }
}

async function isCodeBuddyWebUi(url: string, signal?: AbortSignal): Promise<boolean> {
  try {
    const timeout = AbortSignal.timeout(1000)
    const response = await fetch(url, {
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      redirect: 'error'
    })
    const contentType = response.headers.get('content-type')
    if (!response.ok || !isHtmlContentType(contentType)) {
      await response.body?.cancel()
      return false
    }
    const html = decodeRemoteText(Buffer.from(await response.arrayBuffer()), contentType ?? undefined)
    const { load } = await import('cheerio')
    const $ = load(html)
    // Template contents and SVG titles do not set document.title.
    const title = $('html title')
      .filter((_, element) => element.namespace === 'http://www.w3.org/1999/xhtml')
      .first()
    return codeBuddyWebUi.matchesTitle(title.text())
  } catch {
    return false
  }
}
