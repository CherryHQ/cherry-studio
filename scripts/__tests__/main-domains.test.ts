import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import {
  assertDomainGraphAcyclic,
  FORBIDDEN_DOMAIN_MODULE_PREFIXES,
  HOST_BRIDGE_PREFIX,
  HOST_BRIDGE_SPECS,
  MAIN_DOMAINS
} from '../release/main-domains'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function walkTsFiles(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '__tests__') continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) walkTsFiles(full, out)
    else if (/\.(?:ts|tsx)$/.test(entry.name) && !/\.test\./.test(entry.name)) out.push(full)
  }
  return out
}

describe('main domain split contracts', () => {
  it('registers every HOST_BRIDGE_SPECS specifier in domainHostBridge.ts', () => {
    const bridgeSource = readFileSync(path.resolve('src/main/core/application/domainHostBridge.ts'), 'utf8')
    const mapMatch = bridgeSource.match(/const HOST_STATIC_MODULES[^=]*=\s*\{([\s\S]*?)\n\}/)
    expect(mapMatch).not.toBeNull()

    const staticKeys = [...mapMatch![1].matchAll(/'([^']+)':/g)].map((match) => match[1])
    expect(bridgeSource).toContain("defineProperty(registry, '@main/ai/localModel'")

    const allRegistered = [...staticKeys, '@main/ai/localModel'].sort((a, b) => a.localeCompare(b))
    expect(allRegistered).toEqual([...HOST_BRIDGE_SPECS].sort((a, b) => a.localeCompare(b)))
    expect(HOST_BRIDGE_PREFIX).toBe('__cherry_host__:')
    expect(FORBIDDEN_DOMAIN_MODULE_PREFIXES).toContain('src/main/core/application/')
  })

  it('has zero relative incoming or relative escaping imports across all 4 domains', () => {
    const allMainFiles = walkTsFiles(path.resolve('src/main'))
    for (const domain of MAIN_DOMAINS) {
      const domainRoot = path.resolve(domain.dir) + path.sep
      for (const file of allMainFiles) {
        const source = readFileSync(file, 'utf8')
        const isInside = file.startsWith(domainRoot)
        for (const match of source.matchAll(/(?:import|export)\s+(?!type\b)[\s\S]*?from\s+['"](\.[^'"]+)['"]/g)) {
          const target = path.resolve(path.dirname(file), match[1])
          if (!isInside) {
            expect(target.startsWith(domainRoot) || target === domainRoot.slice(0, -1)).toBe(false)
          } else {
            expect(target.startsWith(domainRoot)).toBe(true)
          }
        }
      }
    }
  })

  it('validates acyclic domain graphs and rejects synthetic cycles', () => {
    const validGraph = new Map<string, string[]>([
      ['knowledge', ['local-model']],
      ['local-model', []],
      ['browser', []],
      ['file-processing', []]
    ])
    expect(() => assertDomainGraphAcyclic(validGraph)).not.toThrow()

    const cyclicGraph = new Map<string, string[]>([
      ['knowledge', ['local-model']],
      ['local-model', ['knowledge']]
    ])
    expect(() => assertDomainGraphAcyclic(cyclicGraph)).toThrow(
      /Circular dependency.*knowledge -> local-model -> knowledge/
    )
  })

  it.each(['file-processing', 'local-model'] as const)(
    'builds %s into a single guarded CJS module and exposes declared exports via host bridge',
    (domainName) => {
      const outDir = mkdtempSync(path.join(tmpdir(), `main-domain-${domainName}-`))
      roots.push(outDir)

      execFileSync('pnpm', ['run', 'build:main-domain'], {
        env: {
          ...process.env,
          NODE_ENV: 'production',
          CHERRY_MAIN_DOMAIN: domainName,
          CHERRY_BUILD_OUT_DIR: outDir
        },
        stdio: 'pipe',
        shell: process.platform === 'win32'
      })

      const domain = MAIN_DOMAINS.find((candidate) => candidate.name === domainName)!
      const bundlePath = path.join(outDir, domain.fileName)
      expect(existsSync(bundlePath)).toBe(true)

      const hostRegistry: Record<string, unknown> = {}
      const stubServiceBase = class {
        constructor() {}
      }
      for (const spec of HOST_BRIDGE_SPECS) {
        hostRegistry[spec] = new Proxy(
          {
            application: { get: () => ({}), register: () => {} },
            loggerService: {
              withContext: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} })
            },
            BaseService: stubServiceBase,
            Injectable: () => () => {},
            DependsOn: () => () => {},
            Conditional: () => () => {},
            ErrorHandling: () => () => {},
            Priority: () => () => {},
            ServicePhase: () => () => {},
            Phase: {
              PreBoot: 'PreBoot',
              Core: 'Core',
              BeforeReady: 'BeforeReady',
              WhenReady: 'WhenReady',
              AfterReady: 'AfterReady',
              Background: 'Background',
              Idle: 'Idle'
            },
            Emitter: class {},
            defineUtilityProcess: (def: unknown) => def,
            serveUtilityProcess: () => {},
            UtilityProcessError: class extends Error {},
            isUtilityProcessError: () => false,
            knowledgeBaseService: {},
            atomicWriteFile: async () => {},
            ensureDir: async () => {},
            remove: async () => {},
            removeDir: async () => {},
            write: async () => {},
            t: (key: string) => key,
            isMac: process.platform === 'darwin',
            isWin: process.platform === 'win32',
            regionService: {},
            createPinnedDispatcher: () => undefined,
            toFileInfo: (x: unknown) => x,
            sanitizeRemoteUrl: (u: string) => u,
            createPdfParser: async () => ({}),
            getPdfPageCount: async () => 0,
            extractPdfTextLayerMarkdown: async () => '',
            inspectPdfText: async () => ({}),
            isMalformedPdfError: () => false,
            isScannedPdf: () => false,
            clampImageForModel: async (x: unknown) => x,
            transcodeToPng: async (x: unknown) => x
          },
          {
            get(target, prop) {
              if (prop in target) return target[prop as keyof typeof target]
              return () => ({})
            }
          }
        )
      }

      const globalHost = globalThis as { __CHERRY_MAIN_HOST_MODULES__?: Record<string, unknown> }
      const previous = globalHost.__CHERRY_MAIN_HOST_MODULES__
      globalHost.__CHERRY_MAIN_HOST_MODULES__ = hostRegistry

      const nodeModule = createRequire(import.meta.url)('node:module') as {
        _load: (request: string, parent: unknown, isMain: boolean) => unknown
      }
      const repoRequire = createRequire(path.resolve('package.json'))
      const origLoad = nodeModule._load
      nodeModule._load = function patchedLoad(request: string, parent: unknown, isMain: boolean) {
        if (request === 'electron') {
          return {
            app: { getPath: () => outDir, getVersion: () => '2.2.6', isPackaged: false },
            net: { fetch: async () => ({ ok: false }) }
          }
        }
        if (
          !request.startsWith('.') &&
          !request.startsWith('/') &&
          !request.startsWith('node:') &&
          !request.startsWith(HOST_BRIDGE_PREFIX)
        ) {
          try {
            return origLoad.call(this, request, parent, isMain)
          } catch {
            return repoRequire(request)
          }
        }
        return origLoad.call(this, request, parent, isMain)
      }

      try {
        const localRequire = createRequire(import.meta.url)
        delete localRequire.cache[localRequire.resolve(bundlePath)]
        const loaded = localRequire(bundlePath) as Record<string, unknown>
        for (const exportName of domain.exports) {
          expect(loaded[exportName], `Missing export ${exportName} on ${domain.fileName}`).toBeDefined()
        }
      } finally {
        nodeModule._load = origLoad
        if (previous === undefined) delete globalHost.__CHERRY_MAIN_HOST_MODULES__
        else globalHost.__CHERRY_MAIN_HOST_MODULES__ = previous
      }
    },
    120_000
  )
})
