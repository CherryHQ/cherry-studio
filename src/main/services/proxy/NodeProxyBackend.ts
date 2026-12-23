import http from 'node:http'
import https from 'node:https'
import { urlToHttpOptions } from 'node:url'

import axios from 'axios'
import { socksDispatcher } from 'fetch-socks'
import { Dispatcher, EnvHttpProxyAgent, errors, getGlobalDispatcher, setGlobalDispatcher } from 'undici'

import { type NodeProxyLogger, ProxyBypassRuleMatcher } from './bypassRules'
import type { ProxyEndpoint } from './proxyRouting'

const SOCKS_DISPATCHER_SYMBOL = Symbol.for('undici.globalDispatcher.1')
const globalDispatcherRegistry = globalThis as typeof globalThis & Record<symbol, Dispatcher | undefined>

interface HttpProxyAgents {
  http: http.Agent
  https: http.Agent
}

const SETTLE_HANDLER_METHODS = new Set<string | symbol>([
  'onComplete',
  'onError',
  'onUpgrade',
  'onResponseEnd',
  'onResponseError',
  'onRequestUpgrade'
])

function isSameProxyEndpoint(a: ProxyEndpoint | null, b: ProxyEndpoint | null): boolean {
  if (a === b) return true
  if (!a || !b || a.kind !== b.kind) return false
  if (a.kind === 'http' && b.kind === 'http') {
    return a.url === b.url
  }
  if (a.kind === 'socks' && b.kind === 'socks') {
    return (
      a.version === b.version &&
      a.host === b.host &&
      a.port === b.port &&
      a.userId === b.userId &&
      a.password === b.password
    )
  }
  return false
}

function wrapDispatchHandler(handler: Dispatcher.DispatchHandler, settle: () => void): Dispatcher.DispatchHandler {
  if (!handler || typeof handler !== 'object') {
    return handler
  }
  return new Proxy(handler, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target)
      if (typeof value !== 'function') {
        return value
      }
      const descriptor = Reflect.getOwnPropertyDescriptor(target, prop)
      if (descriptor && !descriptor.configurable && !descriptor.writable) {
        return value
      }
      if (SETTLE_HANDLER_METHODS.has(prop)) {
        return (...args: unknown[]) => {
          settle()
          return Reflect.apply(value, target, args)
        }
      }
      return (...args: unknown[]) => Reflect.apply(value, target, args)
    }
  })
}

type DispatchKind = 'proxy' | 'direct' | 'forwarded'

class SelectiveDispatcher extends Dispatcher {
  private activeProxyDispatches = 0
  private activeDirectDispatches = 0
  private activeForwardedDispatches = 0
  private retiring = false
  private closed = false
  private closePromise: Promise<void> | null = null
  private proxyClosePromise: Promise<void> | null = null
  private settleTimer: ReturnType<typeof setTimeout> | null = null
  private resolveClose: (() => void) | null = null

  constructor(
    private proxyDispatcher: Dispatcher,
    private directDispatcher: Dispatcher,
    private shouldByPass: (url: string) => boolean,
    private logger?: NodeProxyLogger,
    private getActiveDispatcher?: () => Dispatcher | null
  ) {
    super()
  }

  dispatch(opts: Dispatcher.DispatchOptions, handler: Dispatcher.DispatchHandler) {
    if (!this.closed && this.retiring) {
      // Forward in-flight continuations (such as 302 redirects) to the active dispatcher and track
      // only this wrapper's retirement lifetime, so obsolete proxy cleanup stays independent.
      const candidate = this.getActiveDispatcher?.()
      const fallback = candidate && candidate !== this ? candidate : this.directDispatcher
      return this.dispatchTracked(fallback, opts, handler, 'forwarded')
    }

    if (this.closed) {
      // Match undici's destroyed-dispatcher contract once retirement has finalized.
      if (typeof handler.onError === 'function') {
        handler.onError(new errors.ClientDestroyedError())
        return false
      }
      throw new errors.ClientDestroyedError()
    }
    if (opts.origin && this.shouldByPass(opts.origin.toString())) {
      // Track direct dispatches separately so delayed redirects still forward while close() does not wait on them.
      return this.dispatchTracked(this.directDispatcher, opts, handler, 'direct')
    }
    return this.dispatchTracked(this.proxyDispatcher, opts, handler, 'proxy')
  }

  close(): Promise<void> {
    if (this.closePromise) {
      return this.closePromise
    }

    if (this.hasNoActiveDispatches()) {
      this.closed = true
      this.closePromise = this.closeProxyDispatcherOnce()
      return this.closePromise
    }

    this.retiring = true
    if (this.activeProxyDispatches === 0) {
      this.closePromise = this.closeProxyDispatcherOnce()
      return this.closePromise
    }

    this.closePromise = new Promise<void>((resolve) => {
      this.resolveClose = resolve
    })
    return this.closePromise
  }

  async destroy(): Promise<void> {
    this.clearSettleTimer()
    this.retiring = false
    this.closed = true
    try {
      await this.proxyDispatcher.destroy()
    } catch (error) {
      this.logger?.error?.('Failed to destroy dispatcher:', error)
    } finally {
      this.finishClose()
    }
  }

  private dispatchTracked(
    target: Dispatcher,
    opts: Dispatcher.DispatchOptions,
    handler: Dispatcher.DispatchHandler,
    kind: DispatchKind
  ): boolean {
    if (kind === 'proxy') {
      this.activeProxyDispatches++
    } else if (kind === 'direct') {
      this.activeDirectDispatches++
    } else {
      this.activeForwardedDispatches++
    }
    let settled = false
    const settle = () => {
      if (settled) return
      settled = true
      if (kind === 'proxy') {
        this.activeProxyDispatches--
        if (this.retiring && this.activeProxyDispatches === 0) {
          void this.closeProxyDispatcherOnce().finally(() => this.finishClose())
        }
      } else if (kind === 'direct') {
        this.activeDirectDispatches--
      } else {
        this.activeForwardedDispatches--
      }
      if (this.retiring && this.hasNoActiveDispatches()) {
        this.scheduleMarkClosed()
      }
    }

    const trackedHandler = wrapDispatchHandler(handler, settle)
    try {
      return target.dispatch(opts, trackedHandler)
    } catch (error) {
      settle()
      throw error
    }
  }

  private clearSettleTimer(): void {
    if (this.settleTimer !== null) {
      clearTimeout(this.settleTimer)
      this.settleTimer = null
    }
  }

  private hasNoActiveDispatches(): boolean {
    return this.activeProxyDispatches === 0 && this.activeDirectDispatches === 0 && this.activeForwardedDispatches === 0
  }

  private scheduleMarkClosed(): void {
    if (this.settleTimer !== null || !this.retiring || this.closed) {
      return
    }
    // Wait past the microtask queue so fetch's redirect loop can dispatch the next hop
    // before this retired dispatcher transitions to closed.
    this.settleTimer = setTimeout(() => {
      this.settleTimer = null
      if (this.retiring && !this.closed && this.hasNoActiveDispatches()) {
        this.retiring = false
        this.closed = true
      }
    }, 0)
  }

  private finishClose(): void {
    const resolve = this.resolveClose
    this.resolveClose = null
    resolve?.()
  }

  private closeProxyDispatcherOnce(): Promise<void> {
    if (!this.proxyClosePromise) {
      this.proxyClosePromise = this.closeProxyDispatcher()
    }
    return this.proxyClosePromise
  }

  private async closeProxyDispatcher(): Promise<void> {
    try {
      await this.proxyDispatcher.close()
    } catch (error) {
      this.logger?.error?.('Failed to close dispatcher:', error)
      void this.proxyDispatcher.destroy()
    }
  }
}

export class NodeProxyBackend {
  private proxyDispatcher: Dispatcher | null = null
  private httpProxyAgents: HttpProxyAgents | null = null
  private currentEndpoint: ProxyEndpoint | null = null
  private currentProxyUrl: string | undefined = undefined
  private readonly proxyBypassRuleMatcher = new ProxyBypassRuleMatcher()
  private readonly originalGlobalDispatcher: Dispatcher
  private readonly originalSocksDispatcher: Dispatcher
  private readonly originalHttpGet: typeof http.get
  private readonly originalHttpRequest: typeof http.request
  private readonly originalHttpsGet: typeof https.get
  private readonly originalHttpsRequest: typeof https.request
  private readonly originalAxiosAdapter

  constructor(private logger?: NodeProxyLogger) {
    this.originalGlobalDispatcher = getGlobalDispatcher()
    this.originalSocksDispatcher = globalDispatcherRegistry[SOCKS_DISPATCHER_SYMBOL] ?? this.originalGlobalDispatcher
    this.originalHttpGet = http.get
    this.originalHttpRequest = http.request
    this.originalHttpsGet = https.get
    this.originalHttpsRequest = https.request
    this.originalAxiosAdapter = axios.defaults.adapter
  }

  async configure(
    proxyUrl: string | undefined,
    endpoint: ProxyEndpoint | null,
    bypassRules: string[],
    applyEnvironment: () => void
  ): Promise<void> {
    const reuseEndpoint =
      endpoint !== null && isSameProxyEndpoint(this.currentEndpoint, endpoint) && this.currentProxyUrl === proxyUrl
    const httpProxyAgents =
      endpoint === null
        ? null
        : reuseEndpoint && this.httpProxyAgents
          ? this.httpProxyAgents
          : await this.createHttpProxyAgents(proxyUrl!, endpoint)

    this.proxyBypassRuleMatcher.updateByPassRules(bypassRules, this.logger)
    applyEnvironment()
    if (!reuseEndpoint || !this.proxyDispatcher) {
      this.setGlobalFetchProxy(endpoint)
    }
    if (!reuseEndpoint || !this.httpProxyAgents) {
      this.setGlobalHttpProxy(httpProxyAgents)
    }
    this.currentEndpoint = endpoint
    this.currentProxyUrl = proxyUrl
  }

  private async createHttpProxyAgents(proxyUrl: string, endpoint: ProxyEndpoint): Promise<HttpProxyAgents> {
    if (endpoint.kind === 'socks') {
      const { SocksProxyAgent } = await import('socks-proxy-agent')
      return { http: new SocksProxyAgent(proxyUrl), https: new SocksProxyAgent(proxyUrl) }
    }

    const [{ HttpProxyAgent }, { HttpsProxyAgent }] = await Promise.all([
      import('http-proxy-agent'),
      import('https-proxy-agent')
    ])
    return { http: new HttpProxyAgent(endpoint.url), https: new HttpsProxyAgent(endpoint.url) }
  }

  private setGlobalHttpProxy(agents: HttpProxyAgents | null): void {
    const previousAgents = this.httpProxyAgents
    this.httpProxyAgents = agents

    if (!agents) {
      http.get = this.originalHttpGet
      http.request = this.originalHttpRequest
      https.get = this.originalHttpsGet
      https.request = this.originalHttpsRequest
    } else {
      http.get = this.bindHttpMethod(this.originalHttpGet, agents.http)
      http.request = this.bindHttpMethod(this.originalHttpRequest, agents.http)
      https.get = this.bindHttpMethod(this.originalHttpsGet, agents.https, 'https:')
      https.request = this.bindHttpMethod(this.originalHttpsRequest, agents.https, 'https:')
    }

    for (const agent of new Set(previousAgents ? [previousAgents.http, previousAgents.https] : [])) {
      try {
        agent.destroy()
      } catch (error) {
        this.logger?.error?.('Failed to destroy proxy agent:', error)
      }
    }
  }

  // oxlint-disable-next-line @typescript-eslint/no-unsafe-function-type
  private bindHttpMethod(originalMethod: Function, agent: http.Agent, defaultProtocol = 'http:') {
    return (...args: any[]) => {
      let url: string | URL | undefined
      let options: http.RequestOptions | https.RequestOptions
      let callback: ((res: http.IncomingMessage) => void) | undefined

      if (typeof args[0] === 'string' || args[0] instanceof URL) {
        url = args[0]
        if (typeof args[1] === 'function') {
          options = {}
          callback = args[1]
        } else {
          options = { ...args[1] }
          callback = args[2]
        }
      } else {
        options = { ...args[0] }
        callback = args[1]
      }

      const targetOptions = url
        ? { ...urlToHttpOptions(typeof url === 'string' ? new URL(url) : url), ...options }
        : options
      const defaultAgent =
        targetOptions._defaultAgent || (defaultProtocol === 'https:' ? https.globalAgent : http.globalAgent)
      const protocol = targetOptions.protocol || (Reflect.get(defaultAgent, 'protocol') as string)
      const hostname = targetOptions.hostname || targetOptions.host || 'localhost'
      const host = hostname.includes(':') && !hostname.startsWith('[') ? `[${hostname}]` : hostname
      const targetAgent = typeof targetOptions.agent === 'boolean' ? defaultAgent : targetOptions.agent || defaultAgent
      const port =
        targetOptions.port || targetOptions.defaultPort || (Reflect.get(targetAgent, 'defaultPort') as number) || 80

      if (this.proxyBypassRuleMatcher.isByPass(`${protocol}//${host}:${port}`, this.logger)) {
        return url ? originalMethod(url, options, callback) : originalMethod(options, callback)
      }
      if (options.agent instanceof https.Agent) {
        // Per-request TLS option — mutating the shared proxy agent would leak
        // the caller's rejectUnauthorized to later unrelated requests.
        const tlsStance = options.agent.options.rejectUnauthorized
        if (typeof tlsStance === 'boolean') {
          ;(options as https.RequestOptions).rejectUnauthorized = tlsStance
        }
      }
      options.agent = agent
      return url ? originalMethod(url, options, callback) : originalMethod(options, callback)
    }
  }

  private setGlobalFetchProxy(endpoint: ProxyEndpoint | null): void {
    const previousDispatcher = this.proxyDispatcher

    if (!endpoint) {
      this.proxyDispatcher = null
      setGlobalDispatcher(this.originalGlobalDispatcher)
      globalDispatcherRegistry[SOCKS_DISPATCHER_SYMBOL] = this.originalSocksDispatcher
      axios.defaults.adapter = this.originalAxiosAdapter
      void previousDispatcher?.close()
      return
    }

    const nextDispatcher =
      endpoint.kind === 'http'
        ? // NO_PROXY is disabled for the in-process agent: undici's NO_PROXY matching is flat, so it
          // would outvote the ordered `<-loopback>` semantics. SelectiveDispatcher's matcher is the
          // single bypass decision here; child processes still get NO_PROXY through the environment.
          new SelectiveDispatcher(
            new EnvHttpProxyAgent({ noProxy: '' }),
            this.originalGlobalDispatcher,
            (origin) => this.proxyBypassRuleMatcher.isByPass(origin, this.logger),
            this.logger,
            () => this.proxyDispatcher
          )
        : new SelectiveDispatcher(
            socksDispatcher({
              port: endpoint.port,
              type: endpoint.version,
              host: endpoint.host,
              userId: endpoint.userId,
              password: endpoint.password
            }),
            this.originalSocksDispatcher,
            (origin) => this.proxyBypassRuleMatcher.isByPass(origin, this.logger),
            this.logger,
            () => this.proxyDispatcher
          )

    this.proxyDispatcher = nextDispatcher
    axios.defaults.adapter = 'fetch'
    if (endpoint.kind === 'http') {
      // Clear any previous SOCKS override before installing the HTTP dispatcher.
      globalDispatcherRegistry[SOCKS_DISPATCHER_SYMBOL] = this.originalSocksDispatcher
      setGlobalDispatcher(nextDispatcher)
    } else {
      setGlobalDispatcher(nextDispatcher)
      globalDispatcherRegistry[SOCKS_DISPATCHER_SYMBOL] = nextDispatcher
    }
    void previousDispatcher?.close()
  }
}
