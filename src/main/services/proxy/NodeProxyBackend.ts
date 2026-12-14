import http from 'node:http'
import https from 'node:https'
import type { LookupFunction } from 'node:net'
import { urlToHttpOptions } from 'node:url'

import axios from 'axios'
import { socksDispatcher } from 'fetch-socks'
import {
  Agent,
  type buildConnector,
  Dispatcher,
  EnvHttpProxyAgent,
  getGlobalDispatcher,
  setGlobalDispatcher
} from 'undici'

import { type NodeProxyLogger, ProxyBypassRuleMatcher } from './bypassRules'
import type { ProxyEndpoint } from './proxyRouting'

export type ScopedTlsTrustPolicy =
  | { readonly mode: 'default' }
  | {
      readonly mode: 'append-custom-ca'
      readonly rootCAs: readonly string[]
      readonly fingerprints?: readonly string[]
      readonly bundleFilePath?: string
    }

const BYPASS_GLOBAL_PROXY_AGENT_SYMBOL = Symbol.for('cherrystudio.proxy.bypassGlobalAgent')

const SOCKS_DISPATCHER_SYMBOL = Symbol.for('undici.globalDispatcher.1')
const globalDispatcherRegistry = globalThis as typeof globalThis & Record<symbol, Dispatcher | undefined>

interface HttpProxyAgents {
  http: http.Agent
  https: http.Agent
}

export interface ScopedDispatcherOptions {
  readonly lookup?: LookupFunction
  readonly tlsPolicy?: ScopedTlsTrustPolicy
}

interface SelectiveDispatcherOptions {
  readonly ownsDirectDispatcher?: boolean
}

export class SelectiveDispatcher extends Dispatcher {
  constructor(
    private proxyDispatcher: Dispatcher,
    private directDispatcher: Dispatcher,
    private shouldByPass: (url: string) => boolean,
    private logger?: NodeProxyLogger,
    private options?: SelectiveDispatcherOptions
  ) {
    super()
  }

  dispatch(opts: Dispatcher.DispatchOptions, handler: Dispatcher.DispatchHandlers) {
    if (opts.origin && this.shouldByPass(opts.origin.toString())) {
      return this.directDispatcher.dispatch(opts, handler)
    }
    return this.proxyDispatcher.dispatch(opts, handler)
  }

  async close(): Promise<void> {
    try {
      await this.proxyDispatcher.close()
    } catch (error) {
      this.logger?.error?.('Failed to close dispatcher:', error)
      void this.proxyDispatcher.destroy()
    }

    if (this.options?.ownsDirectDispatcher && this.directDispatcher !== this.proxyDispatcher) {
      try {
        await this.directDispatcher.close()
      } catch (error) {
        this.logger?.error?.('Failed to close direct dispatcher:', error)
        void this.directDispatcher.destroy()
      }
    }
  }

  async destroy(): Promise<void> {
    try {
      await this.proxyDispatcher.destroy()
    } catch (error) {
      this.logger?.error?.('Failed to destroy dispatcher:', error)
    }

    if (this.options?.ownsDirectDispatcher && this.directDispatcher !== this.proxyDispatcher) {
      try {
        await this.directDispatcher.destroy()
      } catch (error) {
        this.logger?.error?.('Failed to destroy direct dispatcher:', error)
      }
    }
  }
}

/**
 * Builds an isolated `SelectiveDispatcher` honoring the current HTTP/SOCKS proxy,
 * ordered bypass rules, optional `connect.lookup` on the direct `Agent`, and strict TLS CA policy.
 */
export function createScopedProxyDispatcher(params: {
  readonly endpoint: ProxyEndpoint | null
  readonly bypassRules: readonly string[]
  readonly options?: ScopedDispatcherOptions
  readonly logger?: NodeProxyLogger
}): Dispatcher {
  const { endpoint, bypassRules, options, logger } = params
  const ca = options?.tlsPolicy?.mode === 'append-custom-ca' ? [...options.tlsPolicy.rootCAs] : undefined
  const tlsOptions: buildConnector.BuildOptions = {
    rejectUnauthorized: true,
    ...(ca ? { ca } : {})
  }

  const directDispatcher = new Agent({
    connect: {
      ...tlsOptions,
      ...(options?.lookup ? { lookup: options.lookup } : {})
    }
  })

  if (!endpoint) {
    return new SelectiveDispatcher(directDispatcher, directDispatcher, () => true, logger, {
      ownsDirectDispatcher: true
    })
  }

  const matcher = new ProxyBypassRuleMatcher()
  matcher.updateByPassRules([...bypassRules], logger)
  const shouldByPass = (origin: string) => matcher.isByPass(origin, logger)

  if (endpoint.kind === 'http') {
    const envProxyOptions: EnvHttpProxyAgent.Options & {
      requestTls?: buildConnector.BuildOptions
      proxyTls?: buildConnector.BuildOptions
    } = {
      noProxy: '',
      httpProxy: endpoint.url,
      httpsProxy: endpoint.url,
      requestTls: tlsOptions,
      proxyTls: tlsOptions
    }
    return new SelectiveDispatcher(new EnvHttpProxyAgent(envProxyOptions), directDispatcher, shouldByPass, logger, {
      ownsDirectDispatcher: true
    })
  }

  return new SelectiveDispatcher(
    socksDispatcher(
      {
        port: endpoint.port,
        type: endpoint.version,
        host: endpoint.host,
        userId: endpoint.userId,
        password: endpoint.password
      },
      { connect: tlsOptions }
    ),
    directDispatcher,
    shouldByPass,
    logger,
    { ownsDirectDispatcher: true }
  )
}

export class NodeProxyBackend {
  private proxyDispatcher: Dispatcher | null = null
  private httpProxyAgents: HttpProxyAgents | null = null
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
    const httpProxyAgents = endpoint ? await this.createHttpProxyAgents(proxyUrl!, endpoint) : null
    this.proxyBypassRuleMatcher.updateByPassRules(bypassRules, this.logger)
    applyEnvironment()
    this.setGlobalFetchProxy(endpoint)
    this.setGlobalHttpProxy(httpProxyAgents)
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

      if (
        options.agent &&
        typeof options.agent === 'object' &&
        Reflect.get(options.agent, BYPASS_GLOBAL_PROXY_AGENT_SYMBOL) === true
      ) {
        return url ? originalMethod(url, options, callback) : originalMethod(options, callback)
      }
      if (this.proxyBypassRuleMatcher.isByPass(`${protocol}//${host}:${port}`, this.logger)) {
        return url ? originalMethod(url, options, callback) : originalMethod(options, callback)
      }
      if (options.agent instanceof https.Agent) {
        // Per-request TLS option — mutating the shared proxy agent would leak
        // the caller's rejectUnauthorized or ca to later unrelated requests.
        const tlsStance = options.agent.options.rejectUnauthorized
        if (typeof tlsStance === 'boolean') {
          ;(options as https.RequestOptions).rejectUnauthorized = tlsStance
        }
        if (options.agent.options.ca !== undefined && (options as https.RequestOptions).ca === undefined) {
          ;(options as https.RequestOptions).ca = options.agent.options.ca
        }
      }
      options.agent = agent
      return url ? originalMethod(url, options, callback) : originalMethod(options, callback)
    }
  }

  private setGlobalFetchProxy(endpoint: ProxyEndpoint | null): void {
    if (!endpoint) {
      setGlobalDispatcher(this.originalGlobalDispatcher)
      globalDispatcherRegistry[SOCKS_DISPATCHER_SYMBOL] = this.originalSocksDispatcher
      void this.proxyDispatcher?.close()
      this.proxyDispatcher = null
      axios.defaults.adapter = this.originalAxiosAdapter
      return
    }

    axios.defaults.adapter = 'fetch'
    if (endpoint.kind === 'http') {
      // NO_PROXY is disabled for the in-process agent: undici's NO_PROXY matching is flat, so it
      // would outvote the ordered `<-loopback>` semantics. SelectiveDispatcher's matcher is the
      // single bypass decision here; child processes still get NO_PROXY through the environment.
      this.proxyDispatcher = new SelectiveDispatcher(
        new EnvHttpProxyAgent({ noProxy: '' }),
        this.originalGlobalDispatcher,
        (origin) => this.proxyBypassRuleMatcher.isByPass(origin, this.logger),
        this.logger
      )
      setGlobalDispatcher(this.proxyDispatcher)
      return
    }

    this.proxyDispatcher = new SelectiveDispatcher(
      socksDispatcher({
        port: endpoint.port,
        type: endpoint.version,
        host: endpoint.host,
        userId: endpoint.userId,
        password: endpoint.password
      }),
      this.originalSocksDispatcher,
      (origin) => this.proxyBypassRuleMatcher.isByPass(origin, this.logger),
      this.logger
    )
    setGlobalDispatcher(this.proxyDispatcher)
    globalDispatcherRegistry[SOCKS_DISPATCHER_SYMBOL] = this.proxyDispatcher
  }
}
