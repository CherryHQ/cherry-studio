import { createRequire } from 'node:module'
import path from 'node:path'

interface MainDomainSpec {
  name: string
  unitName: string
  dir: string
  entry: string
  specifier: string
  fileName: string
  requiresAgentRuntimes: boolean
  exports: string[]
  inputPaths: string[]
  excludePaths: string[]
}

const {
  assertDomainGraphAcyclic,
  FORBIDDEN_DOMAIN_MODULE_PREFIXES,
  HOST_BRIDGE_PREFIX,
  HOST_BRIDGE_SPECS,
  MAIN_DOMAINS
} = createRequire(import.meta.url)('./release/main-domains.js') as {
  HOST_BRIDGE_PREFIX: string
  MAIN_DOMAINS: MainDomainSpec[]
  HOST_BRIDGE_SPECS: string[]
  FORBIDDEN_DOMAIN_MODULE_PREFIXES: string[]
  assertDomainGraphAcyclic: (adjacencyMap: Map<string, string[]>) => void
}

const allowedHostSpecs = new Set(HOST_BRIDGE_SPECS)
const domainBySpecifier = new Map(MAIN_DOMAINS.map((domain) => [domain.specifier, domain]))

interface EmittedChunk {
  type: string
  fileName: string
  isEntry?: boolean
  imports?: string[]
  dynamicImports?: string[]
  modules?: Record<string, unknown>
}

export function mainDomainHostRedirectPlugin(domain: MainDomainSpec) {
  return {
    name: `cherry-main-domain-host-redirect-${domain.name}`,
    enforce: 'pre' as const,
    resolveId(
      this: { resolve: (id: string, importer?: string, options?: { skipSelf?: boolean }) => Promise<unknown> },
      source: string,
      importer?: string
    ) {
      if (source === domain.specifier) {
        return this.resolve(path.resolve(process.cwd(), domain.entry), importer, { skipSelf: true })
      }
      if (source.startsWith(`${domain.specifier}/`)) {
        const subPath = source.slice(domain.specifier.length + 1)
        return this.resolve(path.resolve(process.cwd(), domain.dir, subPath), importer, { skipSelf: true })
      }
      if (/^@(?:application|logger|data|main)(?:\/|$)/.test(source)) {
        return { id: `${HOST_BRIDGE_PREFIX}${source}`, external: true }
      }
      return null
    }
  }
}

export function mainDomainGuardPlugin(domain: MainDomainSpec) {
  return {
    name: `cherry-main-domain-guard-${domain.name}`,
    generateBundle(_options: unknown, bundle: Record<string, EmittedChunk>) {
      const chunks = Object.values(bundle).filter((item) => item.type === 'chunk')
      if (chunks.length !== 1 || chunks[0].fileName !== domain.fileName) {
        throw new Error(
          `Main domain ${domain.name} must emit a single ${domain.fileName} chunk, got: ${chunks.map((c) => c.fileName).join(', ')}`
        )
      }

      const chunk = chunks[0]
      if (/(^|\/)node_modules\//.test(chunk.fileName)) {
        throw new Error(`Main domain chunk must not be emitted under node_modules/: ${chunk.fileName}`)
      }

      for (const moduleId of Object.keys(chunk.modules ?? {})) {
        if (moduleId.startsWith('\0')) continue
        const cleanId = moduleId.split('?')[0]
        const rel = path.posix.normalize(path.relative(process.cwd(), cleanId).replace(/\\/g, '/'))
        if (FORBIDDEN_DOMAIN_MODULE_PREFIXES.some((prefix) => rel.startsWith(prefix))) {
          throw new Error(`Main domain ${domain.name} must not bundle host singleton module: ${rel}`)
        }
        if (rel.startsWith('src/main/') && !rel.startsWith(`${domain.dir}/`)) {
          throw new Error(`Main domain ${domain.name} must not bundle foreign src/main module: ${rel}`)
        }
      }

      const adjacency = new Map<string, string[]>()
      const neighbors: string[] = []
      for (const imported of [...(chunk.imports ?? []), ...(chunk.dynamicImports ?? [])]) {
        if (!imported.startsWith(HOST_BRIDGE_PREFIX)) continue
        const spec = imported.slice(HOST_BRIDGE_PREFIX.length)
        if (!allowedHostSpecs.has(spec)) {
          throw new Error(`Main domain ${domain.name} imported unapproved host specifier: ${spec}`)
        }
        const targetDomain = domainBySpecifier.get(spec)
        if (targetDomain && targetDomain.name !== domain.name) {
          neighbors.push(targetDomain.name)
        }
      }
      adjacency.set(domain.name, neighbors)
      assertDomainGraphAcyclic(adjacency)
    }
  }
}
