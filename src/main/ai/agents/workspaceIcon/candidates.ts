import { posix } from 'node:path'

import { memoize } from 'es-toolkit'

import { iconFormat, isIconComposerPath } from '@shared/utils/workspaceIcon'

import {
  APP_MANIFEST_FILES,
  BUILD_ICON_FILES,
  excluded,
  ownsApplication,
  type DeclarationReader,
  declarationReader,
  readAppDeclarations,
  readDotNetDeclarations,
  readSiteDeclarations,
  readSourceSiteDeclarations
} from './declarations'
import {
  DirectoryScanLimit,
  ICON_LIMITS,
  type IconCandidate,
  type IconEntry,
  type IconReader,
  IncompleteDiscovery
} from './types'

type Declarations = Awaited<ReturnType<typeof readAppDeclarations>>
type App = Declarations & {
  directory: string
  entries: IconEntry[]
  names: Set<string>
  distance: number
  isGroup: boolean
  isAndroidContainer?: boolean
}

type List = (directory: string) => Promise<IconEntry[] | undefined>
type Candidates = Iterable<string | IconCandidate>

const GROUP = /^(?:apps|packages|clients|platforms|projects|products|plugins|extensions|services|ios|macos)$/i
const COMPONENT =
  /^(?:src|src-tauri|resources|assets|images|icons|public|static|android|app|scripts|bin|lib|web|.*\.(?:xcassets|xcodeproj|xcworkspace))$/i
const UNRELATED = /^(?:artifacts|tools|tooling|screenshots|scripts)$/i
const BRAND_ICON = /^(?:logo|icon|app[-_. ]?(?:icon|logo))$/i
const BRAND_PREFIX = /^(?:(?:app[-_. ]*)?(?:logo|icon)|brand(?:[-_. ]*mark)?)[-_. ]+/i
const BRAND_SUFFIX = /[-_. ]+(?:(?:app[-_. ]*)?(?:logo|icon)|brand(?:[-_. ]*mark)?)$/i
const SITE_ICON = /^(?:favicon|apple-touch-icon|android-chrome)(?:[-_.]\d+(?:x\d+)?)?$/i
const NEXT_ICON = /^(?:icon|apple-icon)\d*$/i
const SITE_ROOTS = ['public', 'static'] as const
const SITE_ENTRY_FOLDERS = ['', ...SITE_ROOTS, 'app', 'src/app']
const SITE_FOLDERS = [...SITE_ENTRY_FOLDERS, 'src', 'assets', 'src/lib/assets', 'web', 'web/public']
const RESOURCE_ICON_FILES = new Set([...BUILD_ICON_FILES, 'icon.webp'])
const FAVICON_FILES = new Set(['favicon.ico', 'favicon.png', 'favicon.svg', 'favicon.webp'])
const GENERIC_BRAND_FOLDERS = new Set([...SITE_ENTRY_FOLDERS, 'assets', 'resources', 'src/assets', 'icons'])
const BRAND_FOLDERS = new Set([...SITE_FOLDERS, ...GENERIC_BRAND_FOLDERS])

function projectName(name: string) {
  return posix
    .basename(name)
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[-_. ]/g, '')
}

function isNamedBrand(stem: string, names: Set<string>) {
  return [BRAND_PREFIX, BRAND_SUFFIX].some(
    (affix) => affix.test(stem) && names.has(projectName(stem.replace(affix, '')))
  )
}

function fileNames(entries: IconEntry[]) {
  return new Set(entries.filter((entry) => !entry.isDirectory).map((entry) => entry.name))
}

function hasGradleFile(entries: IconEntry[], script: 'settings' | 'build') {
  const file = script + '.gradle'
  return entries.some(({ name, isDirectory }) => !isDirectory && (name === file || name === file + '.kts'))
}

function hasAndroidModule(names: Set<string>, entries: IconEntry[]) {
  return names.has('src') && hasGradleFile(entries, 'build')
}

function buildIcons(app: App) {
  const images = new Set(app.resources)
  if (!app.hasBuildResources && app.names.has('build')) {
    for (const name of BUILD_ICON_FILES) {
      images.add(posix.join(app.directory, 'build', name))
    }
  }
  return images
}

/** List a conventional component only when its parent contains it. */
async function componentEntries(list: List, app: App, folder: string) {
  let directory = app.directory
  let entries = app.entries
  for (const [index, name] of folder.split('/').entries()) {
    if (index ? !entries.some((entry) => entry.isDirectory && entry.name === name) : !app.names.has(name)) {
      return []
    }
    directory = posix.join(directory, name)
    entries = (await list(directory)) ?? []
  }
  return entries
}

async function resourceIcons(list: List, app: App, recover: (directory: string) => Promise<string[]>) {
  const images = new Set<string>()
  function add(folder: string, entries: IconEntry[]) {
    const directory = posix.join(app.directory, folder)
    for (const entry of entries) {
      const path = posix.join(directory, entry.name)
      if (entry.isDirectory) {
        if (isIconComposerPath(path + '/icon.json')) images.add(path + '/icon.json')
        continue
      }
      if (!folder && /^appicon\.icns$/i.test(entry.name)) images.add(path)
      if (!folder || /^assets$/i.test(folder) || !iconFormat(entry.name)) continue
      if (RESOURCE_ICON_FILES.has(entry.name.toLowerCase()) || /.+\.icns$/i.test(entry.name)) images.add(path)
      if (/\/windows$/i.test(folder) && /^icon[-_.]\d+(?:x\d+)?\.(?:png|ico)$/i.test(entry.name)) images.add(path)
    }
  }

  add('', app.entries)
  for (const folder of [...app.names].filter((name) => /^(?:resources|assets)$/i.test(name)).sort()) {
    const entries = await componentEntries(list, app, folder)
    add(folder, entries)
    if (!/^resources$/i.test(folder)) continue
    if (!entries.length) {
      for (const path of await recover(posix.join(app.directory, folder))) images.add(path)
    }
    for (const entry of entries) {
      if (!entry.isDirectory || !/^(?:build|windows|design|icon[-_]source)$/i.test(entry.name)) continue
      const nested = posix.join(folder, entry.name)
      add(nested, await componentEntries(list, app, nested))
    }
  }
  // A separately packaged backend owns these icons itself.
  for (const base of ['src-tauri', '']) {
    if (base ? !app.names.has(base) || app.hasIndependentTauri : !app.hasTauriConfig) continue
    for (const file of [
      'icon.png',
      'icon.webp',
      'icon.ico',
      'icon.icns',
      '32x32.png',
      '128x128.png',
      '128x128@2x.png'
    ]) {
      images.add(posix.join(app.directory, base, 'icons', file))
    }
  }
  return images
}

async function androidIcons(list: List, app: App) {
  const images = new Set<string>()
  for (const prefix of ['android/app', 'app', '']) {
    if (prefix ? !app.names.has(prefix.split('/')[0]) : !hasAndroidModule(app.names, app.entries)) continue
    const res = posix.join(app.directory, prefix, 'src/main/res')
    for (const entry of (await list(res)) ?? []) {
      if (!entry.isDirectory || !/^mipmap(?:-[\w-]+)?$/.test(entry.name)) continue
      const folder = posix.join(res, entry.name)
      for (const file of (await list(folder)) ?? []) {
        if (!file.isDirectory && /^ic_launcher(?:_round)?\.(?:png|webp)$/i.test(file.name)) {
          images.add(posix.join(folder, file.name))
        }
      }
    }
  }
  return images
}

function isContainer(directory: string) {
  return GROUP.test(posix.basename(directory)) && !GROUP.test(posix.basename(posix.dirname(directory)))
}

function isGroupResource(name: string) {
  return name === 'build' || name.endsWith('.xcassets')
}

// A child application called "app", "public" or "src-tauri" owns its entire subtree.
// Apply the same boundary before interpreting declarations, native resources and site icons.
function componentNames(isGroup: boolean, entries: IconEntry[]) {
  const owned = isGroup ? entries.filter(({ isDirectory, name }) => !isDirectory || isGroupResource(name)) : entries
  return new Set(owned.map((entry) => entry.name))
}

function children(app: App): string[] {
  const isUnresolved =
    app.directory.split('/').some((part) => GROUP.test(part)) &&
    !app.isPackageBoundary &&
    !hasAndroidModule(app.names, app.entries) &&
    !app.hasDesktopConfig &&
    !app.images.size &&
    !app.hasTauriConfig &&
    !app.hasBuildResources
  return app.entries
    .filter(
      ({ isDirectory, name }) =>
        isDirectory &&
        !excluded(name) &&
        !UNRELATED.test(name) &&
        !/(?:^build$|\.icon$)/i.test(name) &&
        (GROUP.test(name) ||
          (app.hasIndependentTauri && name === 'src-tauri') ||
          (app.hasVite && name === 'public') ||
          (name === 'android' && ownsApplication(app.entries, app.manifest)) ||
          app.isAndroidContainer ||
          app.isGroup ||
          app.hasWorkspaces ||
          isUnresolved ||
          !app.directory)
    )
    .map(({ name }) => name)
    .sort()
}

async function siteIcons(
  reader: DeclarationReader,
  list: List,
  app: App,
  ownsFile: (path: string) => Promise<boolean>
) {
  const declared = new Set<string>()
  const conventional = new Set<string>()
  const owned: DeclarationReader = {
    ...reader,
    async data(path) {
      return (await ownsFile(path)) ? reader.data(path) : {}
    },
    async read(path, maxBytes) {
      return (await ownsFile(path)) ? reader.read(path, maxBytes) : null
    },
    async fingerprint(path) {
      return (await ownsFile(path)) ? reader.fingerprint(path) : null
    }
  }
  // Discovery can drop a large component from its traversal names. The owned reader checks exact paths there.
  const site = { ...app, names: new Set(app.entries.map((entry) => entry.name)) }
  async function addDeclared(images: Set<string>) {
    for (const image of images) {
      if (await ownsFile(image)) declared.add(image)
    }
  }
  let hasAppMarker = !!app.name || app.images.size > 0
  for (const folder of SITE_FOLDERS) {
    const directory = posix.join(app.directory, folder)
    const entries = folder ? await componentEntries(list, app, folder) : app.entries
    const files = fileNames(entries)
    if (folder !== 'src' && folder !== 'assets' && folder !== 'src/lib/assets') {
      await addDeclared(await readSiteDeclarations(owned, directory, files, folder ? undefined : site))
      if (files.has('index.html') || files.has('index.htm') || declared.size) hasAppMarker = true
    }
    for (const file of files) {
      if (!iconFormat(file)) continue
      const stem = posix.parse(file).name
      if (SITE_ICON.test(stem) || (folder.endsWith('app') && NEXT_ICON.test(stem))) {
        conventional.add(posix.join(directory, file))
      }
    }
  }
  await addDeclared(await readSourceSiteDeclarations(owned, app.directory, site.names, app))
  return { declared, conventional, hasAppMarker }
}

async function brandIcons(list: List, app: App, project: string, hasAppMarker: boolean) {
  const trusted = new Set<string>()
  const generic = new Set<string>()
  const names = new Set([projectName(app.name), projectName(app.directory || project)].filter(Boolean))
  const find = (folder: string, entries: IconEntry[]) => {
    const allowGeneric = hasAppMarker && GENERIC_BRAND_FOLDERS.has(folder)
    for (const { name, isDirectory } of entries) {
      const path = posix.join(app.directory, folder, name)
      if (isDirectory) {
        if (folder === 'build' && isIconComposerPath(path + '/icon.json')) trusted.add(path + '/icon.json')
        continue
      }
      if (!iconFormat(name)) continue
      const stem = posix.parse(name).name
      if (isNamedBrand(stem, names) || (folder.endsWith('/icons') && names.has(projectName(stem)))) trusted.add(path)
      else if (allowGeneric && BRAND_ICON.test(stem)) generic.add(path)
    }
  }
  for (const folder of BRAND_FOLDERS) {
    const entries = folder ? await componentEntries(list, app, folder) : app.entries
    find(folder, entries)
  }
  if (!app.hasBuildResources) {
    // Inspect the fixed packaging directory and one small set of intermediate resource scopes.
    const resourceFolder = 'build/resources'
    const resources = await componentEntries(list, app, resourceFolder)
    const scopes = resources.filter(
      ({ name, isDirectory }) => isDirectory && name !== 'icons' && !excluded(name) && !UNRELATED.test(name)
    )
    const folders = ['build', resourceFolder + '/icons']
    if (scopes.length <= 6) {
      for (const { name } of scopes) folders.push(posix.join(resourceFolder, name, 'icons'))
    }
    find(resourceFolder, resources)
    for (const folder of folders) find(folder, await componentEntries(list, app, folder))
  }
  if (app.names.has('.idea')) trusted.add(posix.join(app.directory, '.idea/icon.svg'))
  return { trusted, generic }
}

function peersByDistance<T extends { distance: number }>(items: T[]) {
  return Map.groupBy(
    items.toSorted((a, b) => a.distance - b.distance),
    (app) => app.distance
  ).values()
}

/** Emit complete candidate groups, strongest first, without requiring weaker discovery to finish. */
export async function* findIconCandidateGroups(source: IconReader, rootName: string): AsyncGenerator<IconCandidate[]> {
  const seen = new Set<string>()
  const project = projectName(rootName)
  let truncated = false
  const oversized = new Set<string>()
  let directoryBudgetExhausted = false
  const reader = declarationReader({
    read: source.read,
    // Only discovery reuses probes. Publication rechecks the live file through the original reader.
    fingerprint: memoize(source.fingerprint),
    list: memoize(async (directory: string) => {
      if (directoryBudgetExhausted) throw new DirectoryScanLimit('scan')
      try {
        return await source.list(directory)
      } catch (error) {
        if (error instanceof DirectoryScanLimit) {
          truncated = true
          if (error.scope === 'scan') directoryBudgetExhausted = true
          else oversized.add(directory)
        }
        throw error
      }
    })
  })

  // A bounded directory read returns no entries for that subtree. A changed or inaccessible file still fails the scan.
  async function list(directory: string) {
    try {
      return await reader.list(directory)
    } catch (error) {
      if (!(error instanceof DirectoryScanLimit)) throw error
      return undefined
    }
  }

  const ownershipManifest = (directory: string) => reader.data(posix.join(directory, 'manifest.json'))

  const listComponent: List = async (directory) => {
    const entries = await list(directory)
    if (!entries) return undefined
    if (ownsApplication(entries, {})) return []
    const hasManifest = entries.some(({ name, isDirectory }) => name === 'manifest.json' && !isDirectory)
    return hasManifest && ownsApplication([], await ownershipManifest(directory)) ? [] : entries
  }

  const checkFixedOwnership = memoize(async (directory: string) => {
    for (const name of [...APP_MANIFEST_FILES, 'tauri.conf.json']) {
      if (await reader.fingerprint(posix.join(directory, name))) return false
    }
    if (!(await reader.fingerprint(posix.join(directory, 'manifest.json')))) return true
    const manifest = await ownershipManifest(directory)
    return Object.keys(manifest).length > 0 && !ownsApplication([], manifest)
  })

  // Never admit a truncated prefix or start recovery after hitting the scan-wide limit.
  function recoverOwnedDirectory(directory: string) {
    if (directoryBudgetExhausted || !oversized.has(directory)) return false
    return checkFixedOwnership(directory)
  }

  async function recoverResourceIcons(directory: string) {
    if (!(await recoverOwnedDirectory(directory))) return []
    return [...RESOURCE_ICON_FILES].map((name) => posix.join(directory, name))
  }

  const dotNetDeclarations = new Map<string, ReturnType<typeof readDotNetDeclarations>>()
  function loadDotNetDeclarations(directory: string, names: Set<string>) {
    if (!names.size) return Promise.resolve([])
    let declarations = dotNetDeclarations.get(directory)
    if (!declarations) {
      declarations = readDotNetDeclarations(reader, directory, names)
      dotNetDeclarations.set(directory, declarations)
    }
    return declarations
  }

  /** Check only directories along a declared path. Large directories admit exact probes after fixed marker checks. */
  async function ownsApplicationFile(app: App, path: string, dotNetRoot?: string) {
    const relative = posix.relative(app.directory || '.', path)
    const { dir, base } = posix.parse(relative)
    let directory = app.directory
    let entries: IconEntry[] | undefined = app.entries
    for (const [index, name] of (dir ? dir.split('/') : []).entries()) {
      if (entries && !entries.some((entry) => entry.isDirectory && entry.name === name)) return false
      if (index && isContainer(directory) && !isGroupResource(name)) return false
      directory = posix.join(directory, name)
      if (!index && !app.names.has(name) && (app.isGroup || !(await recoverOwnedDirectory(directory)))) return false
      entries = await listComponent(directory)
      if (!entries && !(await recoverOwnedDirectory(directory))) return false
      if (entries && directory !== dotNetRoot) {
        if ((await loadDotNetDeclarations(directory, fileNames(entries))).length) return false
      }
    }
    return !entries || entries.some((entry) => !entry.isDirectory && entry.name === base)
  }

  async function dotNetIcons(app: App) {
    const src = await componentEntries(listComponent, app, 'src')
    const images: IconCandidate[] = []
    async function add(directory: string, files: Set<string>) {
      for (const image of await loadDotNetDeclarations(directory, files)) {
        if (await ownsApplicationFile(app, image.path, directory)) images.push(image)
      }
    }
    await add(app.directory, app.names)
    await add(posix.join(app.directory, 'src'), fileNames(src))
    if (!app.directory && app.entries.some(({ name, isDirectory }) => !isDirectory && /.+\.slnx?$/i.test(name))) {
      for (const { name, isDirectory } of src) {
        if (!isDirectory || excluded(name) || UNRELATED.test(name)) continue
        const directory = posix.join('src', name)
        const entries = await listComponent(directory)
        if (entries) await add(directory, fileNames(entries))
      }
    }
    return images
  }

  async function conventionalIcons(app: App & { conventional: Set<string> }) {
    if (!oversized.size || directoryBudgetExhausted || app.isGroup) return app.conventional
    const oversizedRoot = oversized.has(app.directory)
    const images = oversizedRoot ? new Set(FAVICON_FILES) : app.conventional
    for (const folder of SITE_ROOTS) {
      const directory = posix.join(app.directory, folder)
      const entries = oversizedRoot ? await listComponent(directory) : undefined
      if (await recoverOwnedDirectory(directory)) {
        for (const name of FAVICON_FILES) images.add(posix.join(directory, name))
      }
      for (const { name, isDirectory } of entries ?? []) {
        if (!isDirectory && FAVICON_FILES.has(name.toLowerCase())) images.add(posix.join(directory, name))
      }
    }
    return images
  }

  async function verifyGroup<T extends { directory: string }>(
    peers: T[],
    paths: (app: T) => Candidates | Promise<Candidates>
  ) {
    const group: IconCandidate[] = []
    for (const app of peers) {
      for (const image of await paths(app)) {
        const candidate = typeof image === 'string' ? { path: image, product: app.directory || '.' } : image
        const { path } = candidate
        if (seen.has(path) || !(await reader.fingerprint(path))) continue
        seen.add(path)
        if (seen.size > ICON_LIMITS.candidates) throw new IncompleteDiscovery()
        group.push(candidate)
      }
    }
    return group
  }

  async function* ranked<T extends { directory: string; distance: number }>(
    items: T[],
    paths: (app: T) => Candidates | Promise<Candidates>
  ) {
    for (const peers of peersByDistance(items)) {
      const group = await verifyGroup(peers, paths)
      if (group.length) yield group
    }
  }

  // A literal declaration needs no general root enumeration.
  const root = { ...(await readAppDeclarations(reader, '')), directory: '', distance: 0 }
  yield* ranked([root], (app) => app.desktopImages)
  yield* ranked([root], (app) => app.images)
  if (root.resources.size) yield* ranked([root], (app) => app.resources)

  const rootEntries = await list('')
  const entries = rootEntries ?? []
  const names = new Set(
    rootEntries ? entries.map((entry) => entry.name) : oversized.has('') ? ['resources', 'build'] : []
  )
  const workspace: App = { ...root, entries, names, isGroup: false }
  yield* ranked([workspace], dotNetIcons)
  yield* ranked([workspace], (app) => resourceIcons(listComponent, app, recoverResourceIcons))
  if (root.hasDesktopConfig) yield* ranked([workspace], buildIcons)

  const apps = [workspace]
  let level = [workspace]
  for (let depth = 1; depth <= ICON_LIMITS.depth; depth++) {
    const next: App[] = []
    for (const parent of level) {
      for (const name of children(parent)) {
        const directory = posix.join(parent.directory, name)
        const entries = await list(directory)
        if (!entries) {
          parent.names.delete(name)
          continue
        }
        const isGroup = isContainer(directory)
        const isAndroidContainer = name === 'android' && hasGradleFile(entries, 'settings')
        const names = componentNames(isGroup, entries)
        const declarations = await readAppDeclarations(reader, directory, names)
        // A Gradle build can own several modules. Leave an unmarked app/ with its parent
        // for the conventional launcher fallback, just like a site's public/ manifest.
        if (!parent.isGroup && (parent.isAndroidContainer || COMPONENT.test(name))) {
          // A declared AppIcon catalog or Android module can establish a product even under App.
          // A conventional Tauri backend shares its config and icons with the parent.
          const isTauriBackend = name === 'src-tauri' && declarations.hasTauriConfig && !parent.hasIndependentTauri
          const hasDeclaration = !isTauriBackend && (declarations.hasTauriConfig || declarations.images.size > 0)
          if (
            !isAndroidContainer &&
            !hasDeclaration &&
            !hasAndroidModule(names, entries) &&
            !ownsApplication(entries, declarations.manifest) &&
            !(await loadDotNetDeclarations(directory, fileNames(entries))).length
          ) {
            continue
          }
          parent.names.delete(name)
        }
        const hasMatchingName = projectName(directory) === project || projectName(declarations.name) === project
        const distance = depth * 2 + Number(!hasMatchingName)
        next.push({ ...declarations, directory, entries, names, distance, isGroup, isAndroidContainer })
      }
    }

    yield* ranked(next, async (app) => [...app.images, ...(await dotNetIcons(app))])
    yield* ranked(next, (app) => resourceIcons(listComponent, app, recoverResourceIcons))
    apps.push(...next)
    level = next
    // A bare build resource falls behind nearby explicit app configuration, but ahead of deeper guesses.
    if (depth === 2 || (depth === 1 && !level.length)) yield* ranked([workspace], buildIcons)
    if (depth === 2) yield* ranked(apps.slice(1), buildIcons)
    else if (depth > 2) yield* ranked(next, buildIcons)
    if (!level.length) break
  }
  if (level.some((app) => children(app).length)) truncated = true

  yield* ranked(apps, (app) => androidIcons(list, app))

  const sites: (Awaited<ReturnType<typeof siteIcons>> & App)[] = []
  yield* ranked(apps, async (app) => {
    const site = await siteIcons(reader, listComponent, app, (path) => ownsApplicationFile(app, path))
    sites.push({ ...app, ...site })
    return site.declared
  })
  yield* ranked(sites, conventionalIcons)

  const genericBrands: { directory: string; distance: number; paths: Set<string> }[] = []
  for (const peers of peersByDistance(sites)) {
    const branding: { directory: string; trusted: Set<string> }[] = []
    for (const app of peers) {
      const { trusted, generic } = await brandIcons(listComponent, app, project, app.hasAppMarker)
      branding.push({ directory: app.directory, trusted })
      if (generic.size) genericBrands.push({ directory: app.directory, distance: app.distance, paths: generic })
    }
    const group = await verifyGroup(branding, (app) => app.trusted)
    if (group.length) yield group
  }
  // An incomplete search can hide stronger evidence than a generic logo.
  if (truncated) throw new IncompleteDiscovery()
  yield* ranked(genericBrands, (app) => app.paths)
}
