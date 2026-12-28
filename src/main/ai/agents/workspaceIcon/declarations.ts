import { posix } from 'node:path'

import { isPlainObject, memoize } from 'es-toolkit'
import { XMLValidator } from 'fast-xml-parser'
import { Parser } from 'htmlparser2'
import { isAlias, parseDocument, visit } from 'yaml'

import { iconFormat, isIconComposerPath } from '@shared/utils/workspaceIcon'

import { DirectoryScanLimit, ICON_LIMITS, type IconCandidate, type IconEntry, type IconReader } from './types'

const MAX_NESTING = 16
const DECODER = new TextDecoder('utf-8', { fatal: true })

type Data = Record<string, unknown>

function object(value: unknown): Data {
  return isPlainObject(value) ? value : {}
}

function withinDepth(value: unknown, depth = 0): boolean {
  return (
    value === null ||
    typeof value !== 'object' ||
    (depth < MAX_NESTING && Object.values(value).every((child) => withinDepth(child, depth + 1)))
  )
}

export function parseIconDeclaration(path: string, bytes: Buffer): Data {
  if (bytes.byteLength > ICON_LIMITS.declarationBytes) return {}
  try {
    const source = DECODER.decode(bytes)
    let data: unknown
    if (/\.ya?ml$/.test(path)) {
      const doc = parseDocument(source, {
        schema: 'failsafe',
        stringKeys: true,
        resolveKnownTags: false,
        merge: false,
        prettyErrors: false
      })
      if (doc.errors.length || doc.warnings.length) return {}
      visit(doc, (_key, node, parents) => {
        // Even aliases to empty collections can have zero expansion cost.
        if (isAlias(node) || parents.length > 2 * MAX_NESTING + 1) throw new Error('Unsupported YAML structure')
      })
      data = doc.toJS({ maxAliasCount: 0 })
    } else {
      data = JSON.parse(source)
    }
    return withinDepth(data) ? object(data) : {}
  } catch {
    return {}
  }
}

export type DeclarationReader = IconReader & { data(path: string): Promise<Data> }

// A manifest can be used for ownership and by several pages with different site roots.
export function declarationReader(reader: IconReader): DeclarationReader {
  return {
    ...reader,
    data: memoize(async (path: string): Promise<Data> => {
      const file = await reader.read(path, ICON_LIMITS.declarationBytes)
      return file ? parseIconDeclaration(path, file.bytes) : {}
    })
  }
}

export function excluded(name: string): boolean {
  return (
    name.startsWith('.') ||
    /^(?:__.*__|node_modules|bower_components|vendor|third[-_]?party|pods|dist|out|target|coverage|cache|tests?|specs?|fixtures?|examples?|demos?|samples?|docs?|documentation|storybook|benchmarks?)$/i.test(
      name
    )
  )
}

// Only HTML and web manifests have a site root. Resolve relative URLs inside that same site.
function localPath(root: string, value: unknown, webBase?: string): string | undefined {
  if (typeof value !== 'string') return
  const isWeb = webBase !== undefined
  const raw = isWeb ? value.split(/[?#]/, 1)[0] : value
  if (!/^[\p{L}\p{M}\p{N} _@()+./-]+$/u.test(raw) || raw.includes('//') || (!isWeb && raw.startsWith('/'))) return
  const relative = raw.startsWith('/') ? posix.normalize(raw.slice(1)) : posix.join(webBase ?? '', raw)
  if (relative.split('/').some((part) => excluded(part) || /[. ]$/.test(part))) return
  return posix.join(root, relative)
}

function imagePath(root: string, value: unknown) {
  const path = localPath(root, value)
  if (!path) return
  if (iconFormat(path)) return path
  return isIconComposerPath(path + '/icon.json') ? path + '/icon.json' : undefined
}

function addImage(images: Set<string>, root: string, value: unknown) {
  const path = imagePath(root, value)
  if (path) images.add(path)
}

export const BUILD_ICON_FILES = ['icon.png', 'icon.svg', 'icon.ico', 'icon.icns'] as const
const BUILDER_FILES = ['electron-builder.yml', 'electron-builder.yaml', 'electron-builder.json']
const BUILDER_PLATFORMS = ['win', 'mac', 'linux']
export const APP_MANIFEST_FILES: ReadonlySet<string> = new Set([
  'package.json',
  'app.json',
  'app.config.json',
  ...BUILDER_FILES
])

function isBrowserExtension(manifest: Data) {
  return manifest.manifest_version === 2 || manifest.manifest_version === 3
}

export function ownsApplication(entries: IconEntry[], manifest: Data) {
  return (
    isBrowserExtension(manifest) ||
    entries.some((entry) => !entry.isDirectory && APP_MANIFEST_FILES.has(entry.name.toLowerCase()))
  )
}

function hasInlineBuilderConfig(config: Data) {
  const namesPackagedProduct =
    typeof config.productName === 'string' &&
    !!config.productName.trim() &&
    (Array.isArray(config.files) || typeof config.files === 'string')
  return (
    !!localPath('', config.icon) ||
    !!localPath('', object(config.directories).buildResources) ||
    typeof config.asar === 'boolean' ||
    BUILDER_PLATFORMS.some((platform) => Object.keys(object(config[platform])).length > 0) ||
    namesPackagedProduct
  )
}

export async function readAppDeclarations(reader: DeclarationReader, root: string, entries?: Set<string>) {
  const images = new Set<string>()
  const resources = new Set<string>()
  const desktopImages = new Set<string>()
  const has = (name: string) => !entries || entries.has(name.split('/')[0])
  const load = (path: string): Promise<Data> => (has(path) ? reader.data(posix.join(root, path)) : Promise.resolve({}))
  const [pkg, expoFile, appFile, manifest, tauri, nestedTauri] = await Promise.all([
    load('package.json'),
    load('app.config.json'),
    load('app.json'),
    load('manifest.json'),
    load('tauri.conf.json'),
    load('src-tauri/tauri.conf.json')
  ])
  const add = (value: unknown) => addImage(images, root, value)
  const addDesktop = (directory: string, value: unknown) => addImage(desktopImages, directory, value)
  const dependency = (name: string) => object(pkg.dependencies)[name] || object(pkg.devDependencies)[name]
  const inlineBuild = object(pkg.build)
  // A tool dependency alone does not establish ownership of a generic build directory.
  let hasDesktopConfig = !!dependency('electron-builder') && hasInlineBuilderConfig(inlineBuild)
  let hasBuildResources = false
  const electron = async (config: Data) => {
    const dir = object(config.directories).buildResources
    // Strip just the separator we append below. Keep absolute paths and doubled separators invalid.
    const folder = typeof dir === 'string' ? dir.replace(/\/$/, '') : 'build'
    if (typeof config.appId === 'string' && config.appId.trim()) hasDesktopConfig = true
    if (typeof dir === 'string' && dir) {
      hasBuildResources = true
      for (const file of BUILD_ICON_FILES) addImage(resources, root, folder + '/' + file)
    }
    for (const icon of [config.icon, ...BUILDER_PLATFORMS.map((platform) => object(config[platform]).icon)]) {
      // Builder resolves a literal in buildResources first. Only independent variants compete on quality.
      const relative = imagePath('', icon)
      if (!relative) continue
      const resource = localPath(root, folder + '/' + relative)
      if (resource && (await reader.fingerprint(resource))) desktopImages.add(resource)
      else desktopImages.add(posix.join(root, relative))
    }
  }
  add(pkg.icon)
  await electron(inlineBuild)
  for (const path of BUILDER_FILES) {
    const config = await load(path)
    // A dedicated builder configuration identifies the desktop app even with the default app ID.
    if (Object.keys(config).length) hasDesktopConfig = true
    await electron(config)
  }
  const expoConfig = Object.keys(expoFile).length ? expoFile : appFile
  const vite = dependency('vite')
  const next = dependency('next')
  const expo = 'expo' in expoConfig ? object(expoConfig.expo) : dependency('expo') ? expoConfig : {}
  add(expo.icon)
  add(object(expo.ios).icon)
  add(object(expo.android).icon)
  if (isBrowserExtension(manifest)) {
    for (const icon of Object.values(object(manifest.icons))) add(icon)
  }
  const tauriIcons = (directory: string, config: Data) => {
    const icons = object(config.bundle ?? object(config.tauri).bundle).icon
    for (const icon of Array.isArray(icons) ? icons : [icons]) addDesktop(directory, icon)
  }
  tauriIcons(root, tauri)
  // Resolve ownership before the first ranking, even when the root declaration can win immediately.
  let hasIndependentTauri = false
  if (entries?.has('src-tauri') || Object.keys(nestedTauri).length) {
    const directory = posix.join(root, 'src-tauri')
    const children = await reader.list(directory).catch((error: unknown) => {
      if (error instanceof DirectoryScanLimit) return undefined
      throw error
    })
    const manifest = children?.some((entry) => entry.name === 'manifest.json')
      ? await load('src-tauri/manifest.json')
      : {}
    hasIndependentTauri = !children || ownsApplication(children, manifest)
    if (!hasIndependentTauri) tauriIcons(directory, nestedTauri)
  }

  async function appleCatalog(dir: string) {
    const base = posix.join(dir, 'AppIcon.appiconset')
    const { images: entries } = await reader.data(posix.join(base, 'Contents.json'))
    if (Array.isArray(entries)) {
      for (const item of entries) addImage(images, base, object(item).filename)
    }
  }
  for (const catalog of ['Assets.xcassets', 'Images.xcassets']) {
    if (has(catalog)) await appleCatalog(posix.join(root, catalog))
  }
  return {
    images: new Set([...desktopImages, ...images]),
    desktopImages,
    resources,
    hasDesktopConfig,
    hasBuildResources,
    hasIndependentTauri,
    hasVite: typeof vite === 'string' && !!vite.trim(),
    hasNext: typeof next === 'string' && !!next.trim(),
    hasWorkspaces: 'workspaces' in pkg,
    isPackageBoundary: !!entries?.has('package.json') && !('workspaces' in pkg) && pkg.private !== true,
    hasTauriConfig: Object.keys(tauri).length > 0 || !!entries?.has('tauri.conf.json'),
    name: typeof pkg.name === 'string' ? pkg.name : '',
    manifest
  }
}

const INERT_ELEMENTS = new Set([
  'template',
  'noscript',
  'iframe',
  'noembed',
  'noframes',
  'xmp',
  'plaintext',
  'style',
  'script',
  'textarea',
  'title'
])

type WebLinks = { icons: Set<string>; manifests: Set<string> }
type SiteApp = { hasVite?: boolean; hasNext?: boolean; names: Set<string> }
type PublicLinks = 'absolute' | 'all' | false

function addWebLink({ icons, manifests }: WebLinks, rel: string, href: string) {
  const relations = rel.toLowerCase().split(/\s+/)
  if (relations.includes('manifest')) manifests.add(href)
  if (relations.includes('icon') || relations.includes('apple-touch-icon')) icons.add(href)
}

function readLinks(bytes: Buffer): WebLinks | undefined {
  const links: WebLinks = { icons: new Set(), manifests: new Set() }
  let depth = 0
  let inert = 0
  const parser = new Parser(
    {
      onopentag(name, attrs) {
        if (++depth > MAX_NESTING || (name === 'base' && attrs.href !== undefined)) {
          throw new Error('Unsupported icon document')
        }
        if (INERT_ELEMENTS.has(name)) inert++
        if (!inert && name === 'link' && attrs.rel && attrs.href) addWebLink(links, attrs.rel, attrs.href)
      },
      onclosetag(name) {
        if (INERT_ELEMENTS.has(name)) inert--
        depth--
      }
    },
    { decodeEntities: false }
  )
  try {
    parser.end(DECODER.decode(bytes))
    return links
  } catch {
    return undefined
  }
}

function siteDeclarations(reader: DeclarationReader, root: string, app?: SiteApp) {
  const images = new Set<string>()
  const manifests = new Map<string, Set<string>>()
  const publicRoot = app?.names.has('public') ? posix.join(root, 'public') : undefined

  function addManifest(path: string, site = root) {
    const sites = manifests.get(path) ?? new Set<string>()
    sites.add(site)
    manifests.set(path, sites)
  }

  async function addLink(
    kind: 'icon' | 'manifest',
    value: unknown,
    source: string,
    base: string,
    preferPublic: PublicLinks
  ) {
    if (typeof value !== 'string') return
    const fromBaseUrl = value.startsWith('%BASE_URL%')
    const tail = fromBaseUrl ? value.slice('%BASE_URL%'.length) : value
    if (fromBaseUrl && (!app?.hasVite || !publicRoot || source !== root || tail.startsWith('//'))) return
    const url = fromBaseUrl ? '/' + tail.replace(/^\//, '') : value
    const relative = localPath('', url, base)
    if (!relative || !(kind === 'icon' ? iconFormat(relative) : /\.(?:json|webmanifest)$/i.test(relative))) return
    const matchesPublic = preferPublic === 'all' || (preferPublic === 'absolute' && url.startsWith('/'))
    const inPublic =
      publicRoot &&
      source === root &&
      (fromBaseUrl || (matchesPublic && (await reader.fingerprint(posix.join(publicRoot, relative)))))
    const site = inPublic ? publicRoot : source
    // A nested site claimed by a separate application is outside this application's declarations.
    if (site === root && app && relative.includes('/') && !app.names.has(relative.split('/')[0])) return
    const path = posix.join(site, relative)
    if (kind === 'manifest') addManifest(path, site)
    else images.add(path)
  }

  async function addLinks(links: WebLinks, source: string, base: string, preferPublic: PublicLinks) {
    for (const value of links.icons) await addLink('icon', value, source, base, preferPublic)
    for (const value of links.manifests) await addLink('manifest', value, source, base, preferPublic)
  }

  async function addPage(page: string, source = root, base = '') {
    const file = await reader.read(posix.join(root, page), ICON_LIMITS.declarationBytes)
    const links = file && readLinks(file.bytes)
    if (links) await addLinks(links, source, base, app?.hasVite || app?.hasNext ? 'absolute' : false)
  }

  async function finish() {
    for (const [path, sites] of manifests) {
      const manifest = await reader.data(path)
      if (!Array.isArray(manifest.icons)) continue
      for (const site of sites) {
        const base = posix.dirname(posix.relative(site || '.', path))
        for (const icon of manifest.icons) await addLink('icon', object(icon).src, site, base, false)
      }
    }
    return images
  }

  return { addManifest, addLinks, addPage, finish }
}

export async function readSiteDeclarations(reader: DeclarationReader, root: string, files: Set<string>, app?: SiteApp) {
  const site = siteDeclarations(reader, root, app)
  for (const name of ['manifest.json', 'manifest.webmanifest', 'site.webmanifest']) {
    if (files.has(name)) site.addManifest(posix.join(root, name))
  }
  for (const page of ['index.html', 'index.htm']) {
    if (files.has(page)) await site.addPage(page)
  }
  return site.finish()
}

const SOURCE_PAGES = [
  ['app/routes/__root.tsx', 'tanstack'],
  ['src/routes/__root.tsx', 'tanstack'],
  ['app/root.tsx', 'root'],
  ['src/root.tsx', 'root'],
  ['app/layout.tsx', 'next'],
  ['src/app/layout.tsx', 'next'],
  ['pages/_document.tsx', 'next'],
  ['src/pages/_document.tsx', 'next'],
  ['pages/_app.tsx', 'next'],
  ['src/pages/_app.tsx', 'next']
] as const

export async function readSourceSiteDeclarations(
  reader: DeclarationReader,
  root: string,
  names: Set<string>,
  app: Omit<SiteApp, 'names'>
) {
  const site = siteDeclarations(reader, root, { ...app, names })
  if (names.has('src')) await site.addPage('src/index.html', root, 'src')
  for (const [path, kind] of SOURCE_PAGES) {
    if (kind === 'next' && !app.hasNext) continue
    if (!names.has(path.split('/')[0])) continue
    const fullPath = posix.join(root, path)
    const file = await reader.read(fullPath, ICON_LIMITS.declarationBytes)
    if (!file) continue
    let source: string
    try {
      source = DECODER.decode(file.bytes)
    } catch {
      continue
    }
    const { readSourceLinks } = await import('./sourceDeclarations')
    const links: WebLinks = { icons: new Set(), manifests: new Set() }
    for (const [rel, href] of readSourceLinks(source, kind, INERT_ELEMENTS)) addWebLink(links, rel, href)
    await site.addLinks(links, root, '', 'all')
  }
  return site.finish()
}

function dotNetIcon(bytes: Buffer) {
  try {
    const source = DECODER.decode(bytes)
    if (/<!\s*(?:DOCTYPE|ENTITY)/i.test(source) || XMLValidator.validate(source) !== true) return undefined

    let depth = 0
    let rootSeen = false
    let literalGroup = false
    let literalProperty = false
    let value: string | undefined
    let icon: string | undefined
    const parser = new Parser(
      {
        onprocessinginstruction(name) {
          if (name !== '?xml' || rootSeen) throw new Error('Unsupported project declaration')
        },
        onopentag(name, attrs) {
          if (++depth > MAX_NESTING) throw new Error('Unsupported project declaration depth')
          if (depth === 1) {
            if (rootSeen || name !== 'Project') throw new Error('Unsupported project root')
            rootSeen = true
          }
          if (depth === 2) literalGroup = name === 'PropertyGroup' && !Object.keys(attrs).length
          if (depth === 3) {
            literalProperty = literalGroup && name === 'ApplicationIcon' && !Object.keys(attrs).length
            value = literalProperty ? '' : undefined
          }
          if (depth > 3) value = undefined
        },
        ontext(text) {
          if (!depth && text.trim()) throw new Error('Unsupported content outside project root')
          if (value !== undefined) value += text
        },
        oncdatastart() {
          if (!depth) throw new Error('Unsupported content outside project root')
          value = undefined
        },
        oncomment() {
          value = undefined
        },
        onclosetag() {
          if (depth-- === 3 && literalProperty) {
            icon = value?.trim().replaceAll('\\', '/')
            value = undefined
          }
        }
      },
      { xmlMode: true, decodeEntities: false }
    )
    parser.end(source)
    return icon
  } catch {
    return undefined
  }
}

export async function readDotNetDeclarations(reader: IconReader, root: string, names: Set<string>) {
  const images: IconCandidate[] = []
  for (const name of names) {
    if (!/\.csproj$/i.test(name) || !localPath('', name)) continue
    const product = posix.join(root, name)
    const file = await reader.read(product, ICON_LIMITS.declarationBytes)
    const path = file && imagePath(root, dotNetIcon(file.bytes))
    if (path) images.push({ path, product })
  }
  return images
}
