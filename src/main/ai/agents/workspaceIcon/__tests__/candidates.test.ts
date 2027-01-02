import { describe, expect, it } from 'vitest'

import { findIconCandidateGroups } from '../candidates'
import { DirectoryScanLimit, ICON_LIMITS, type IconReader, IncompleteDiscovery } from '../types'

type Files = Record<string, string>

function fixture(files: Files) {
  const probes: string[] = []
  const reads: string[] = []
  const listed: string[] = []
  const reader: IconReader = {
    async list(directory) {
      probes.push(directory)
      listed.push(directory)
      const prefix = directory ? directory + '/' : ''
      const entries = new Map<string, boolean>()
      for (const path of Object.keys(files)) {
        if (path.startsWith(prefix)) {
          const [name, child] = path.slice(prefix.length).split('/')
          entries.set(name, child !== undefined)
        }
      }
      if (entries.size > ICON_LIMITS.entriesPerDirectory) throw new DirectoryScanLimit()
      return [...entries].map(([name, isDirectory]) => ({ name, isDirectory }))
    },
    async read(path, limit) {
      reads.push(path)
      probes.push(path)
      const raw = files[path]
      if (raw === undefined || Buffer.byteLength(raw) > limit) return null
      return { bytes: Buffer.from(raw), fingerprint: path }
    },
    async fingerprint(path) {
      probes.push(path)
      return Object.hasOwn(files, path) ? path : null
    }
  }
  const groups = findIconCandidateGroups(reader, 'orchard')
  async function next() {
    const group = await groups.next()
    return group.done ? [] : group.value
  }
  async function collect() {
    const result: string[] = []
    for await (const group of groups) result.push(...group.map(({ path }) => path))
    return result
  }
  return { next, collect, probes, reads, listed }
}

function paths(files: Files) {
  return fixture(files).collect()
}

function oversized(prefix: string): Files {
  return Object.fromEntries(
    Array.from({ length: ICON_LIMITS.entriesPerDirectory + 1 }, (_, i) => [prefix + i + '.txt', ''])
  )
}

function project(icon: string) {
  return '<Project><PropertyGroup><ApplicationIcon>' + icon + '</ApplicationIcon></PropertyGroup></Project>'
}

describe('workspace icon ownership and discovery', () => {
  it.each([
    ['', 'favicon.svg'],
    ['', 'public/favicon.ico'],
    ['', 'resources/build/icon.png'],
    ['resources/', 'resources/icon.png']
  ])('recovers fixed paths in oversized /%s including %s without guessing a brand', async (prefix, path) => {
    const brand = prefix + 'orchard-logo.png'
    const { next, probes } = fixture({ ...oversized(prefix), [path]: '', [brand]: '' })
    expect(await next()).toEqual([{ path, product: '.' }])
    await expect(next()).rejects.toThrow(IncompleteDiscovery)
    expect(probes).not.toContain(brand)
  })

  it.each([false, true])('keeps fixed favicons together across oversized sites (root oversized %s)', async (root) => {
    const { next } = fixture({
      ...(root ? oversized('') : {}),
      ...oversized('public/'),
      ...oversized('static/'),
      'public/favicon.ico': '',
      'static/favicon.png': ''
    })
    expect(await next()).toEqual([
      { path: 'public/favicon.ico', product: '.' },
      { path: 'static/favicon.png', product: '.' }
    ])
    await expect(next()).rejects.toThrow(IncompleteDiscovery)
  })

  it('uses declared resources before enumerating an oversized desktop root', async () => {
    const { next, listed } = fixture({
      ...oversized(''),
      'build/icon.png': '',
      'package.json': '{"build":{"appId":"example.orchard","directories":{"buildResources":"build"}}}'
    })
    expect(await next()).toEqual([{ path: 'build/icon.png', product: '.' }])
    expect(listed).not.toContain('')
    await expect(next()).rejects.toThrow(IncompleteDiscovery)
  })

  it('does not start fixed path recovery after exhausting the global directory budget', async () => {
    const probes: string[] = []
    const reader: IconReader = {
      list: async () => {
        throw new DirectoryScanLimit('scan')
      },
      read: async () => null,
      fingerprint: async (path) => {
        probes.push(path)
        return null
      }
    }
    await expect(findIconCandidateGroups(reader, 'orchard').next()).rejects.toThrow(IncompleteDiscovery)
    expect(probes).toEqual([])
  })

  it.each([
    ['', 'public/package.json', '{}', 'public/favicon.ico'],
    ['public/', 'public/package.json', '{}', 'public/favicon.ico'],
    ['resources/', 'resources/manifest.json', '{"manifest_version":3}', 'resources/icon.png']
  ])('checks for another app in oversized /%s before claiming files beside %s', async (prefix, marker, data, path) => {
    const { next, probes } = fixture({ ...oversized(prefix), [marker]: data, [path]: '' })
    await expect(next()).rejects.toThrow(IncompleteDiscovery)
    expect(probes).not.toContain(path)
  })

  it.each<[string, Files, string, string]>([
    ['Desktop.csproj', { 'Desktop.csproj': project('art/mark.png') }, 'art/', 'Desktop.csproj'],
    [
      'Next',
      {
        'package.json': '{"dependencies":{"next":"1"}}',
        'app/layout.tsx': "export const metadata = { icons: '/mark.png' }"
      },
      'public/',
      '.'
    ],
    [
      'Vite',
      {
        'package.json': '{"dependencies":{"vite":"1"}}',
        'index.html': '<link rel="icon" href="/mark.png">'
      },
      'public/',
      '.'
    ]
  ])('only accepts %s links into large directories owned by the app', async (_, config, prefix, product) => {
    const path = prefix + 'mark.png'
    const files = { ...config, ...oversized(prefix), [path]: '', 'favicon.png': '' }
    expect(await fixture(files).next()).toEqual([{ path, product }])
    const { next, probes } = fixture({ ...files, [prefix + 'package.json']: '{"name":"other"}' })
    expect(await next()).toEqual([{ path: 'favicon.png', product: '.' }])
    expect(probes).not.toContain(path)
  })

  it.each<[Files, string, string]>([
    [
      { 'resources/manifest.json': '{"manifest_version":3,"icons":{"128":"extension.png"}}', 'resources/icon.png': '' },
      'resources/extension.png',
      'resources'
    ],
    [
      { 'app.json': '{"expo":{"ios":{"icon":"art/Brand.icon"}}}', 'public/favicon.png': '' },
      'art/Brand.icon/icon.json',
      '.'
    ],
    [{ 'web/index.html': '<link rel="icon" href="/mark.png">', 'mark.png': '' }, 'web/mark.png', '.']
  ])('prefers the declared asset for %j', async (files, path, product) => {
    expect(await fixture({ ...files, [path]: '' }).next()).toEqual([{ path, product }])
  })

  it('offers the named brands of equally near products before generic logos', async () => {
    const { next, probes } = fixture({
      'apps/amber/package.json': '{"name":"amber"}',
      'apps/amber/assets/amber-logo.svg': '',
      'apps/amber/logo.png': '',
      'apps/zinc/package.json': '{"name":"zinc"}',
      'apps/zinc/assets/zinc-logo.svg': '',
      'apps/zinc/logo.png': ''
    })
    expect(await next()).toEqual([
      { path: 'apps/amber/assets/amber-logo.svg', product: 'apps/amber' },
      { path: 'apps/zinc/assets/zinc-logo.svg', product: 'apps/zinc' }
    ])
    expect(probes).not.toContain('apps/amber/logo.png')
  })

  it('does not guess a generic logo when the brand search is truncated', async () => {
    const { next, probes } = fixture({
      ...oversized('src/assets/'),
      'package.json': '{"name":"orchard"}',
      'logo.png': ''
    })
    await expect(next()).rejects.toThrow(IncompleteDiscovery)
    expect(probes).not.toContain('logo.png')
  })

  it('keeps a named brand when a later peer exceeds the brand directory limit', async () => {
    const files = {
      ...oversized('apps/zinc/build/resources/'),
      'apps/amber/package.json': '{"name":"amber"}',
      'apps/amber/logo.png': '',
      'apps/amber/assets/amber-logo.png': '',
      'apps/zinc/package.json': '{"name":"zinc"}',
      'apps/zinc/logo.png': ''
    }
    const { next, probes } = fixture(files)
    expect(await next()).toEqual([{ path: 'apps/amber/assets/amber-logo.png', product: 'apps/amber' }])
    await expect(next()).rejects.toThrow(IncompleteDiscovery)
    expect(probes).not.toContain('apps/amber/logo.png')
    expect(probes).not.toContain('apps/zinc/logo.png')
  })

  it('leaves a named brand in an independent web application with its owner', async () => {
    const { next } = fixture({
      'package.json': '{"name":"orchard"}',
      'web/package.json': '{"name":"seed"}',
      'web/public/seed-logo.svg': '',
      'web/public/orchard-logo.svg': ''
    })
    expect(await next()).toEqual([{ path: 'web/public/seed-logo.svg', product: 'web' }])
    expect(await next()).toEqual([])
  })

  it.each(['', 'src/'])('prefers the .NET declaration under /%s to ordinary resources', async (prefix) => {
    const path = prefix + 'design/desktop.ico'
    const product = prefix + 'Desktop.csproj'
    const { next } = fixture({
      [product]: project('design/desktop.ico'),
      [path]: '',
      [prefix + 'design/Library.csproj']: '<Project/>',
      'resources/icon.ico': ''
    })
    expect(await next()).toEqual([{ path, product }])
  })

  it.each<[string, Files]>([
    ['package', { 'Desktop.csproj': project('design/app/other.ico'), 'design/app/package.json': '{}' }],
    ['.NET', { 'Desktop.csproj': project('design/app/other.ico'), 'design/app/App.csproj': project('other.ico') }],
    [
      'Next',
      {
        'package.json': '{"dependencies":{"next":"1"}}',
        'app/layout.tsx': "export const metadata = { icons: '/design/app/other.ico' }",
        'design/app/App.csproj': project('other.ico')
      }
    ]
  ])('does not adopt another app’s declared icon through %s', async (_, config) => {
    const { next, probes } = fixture({ ...config, 'favicon.png': '', 'design/app/other.ico': '' })
    expect(await next()).toEqual([{ path: 'favicon.png', product: '.' }])
    expect(probes).not.toContain('design/app/other.ico')
  })

  it.each([
    ['app', 'layout.tsx', "export const metadata = { icons: '/other.png' }"],
    ['src/app', 'layout.tsx', "export const metadata = { icons: '/other.png' }"],
    [
      'src/routes',
      '__root.tsx',
      "import { createRootRoute } from '@tanstack/react-router'; export const Route = createRootRoute({ head: () => ({ links: [{ rel: 'icon', href: '/other.png' }] }) })"
    ],
    ['src', 'index.html', '<link rel="icon" href="/other.png">']
  ])('does not read a fixed source entry owned by an independent app in %s', async (directory, filename, source) => {
    const root = 'apps/portal/'
    const nested = root + directory + '/'
    const { next, probes } = fixture({
      [root + 'package.json']: '{"name":"portal","dependencies":{"next":"1"}}',
      [root + 'favicon.ico']: '',
      [root + 'other.png']: '',
      [nested + 'package.json']: '{"name":"other"}',
      [nested + filename]: source
    })
    expect(await next()).toEqual([{ path: root + 'favicon.ico', product: 'apps/portal' }])
    expect(probes).not.toContain(nested + filename)
  })

  it('ranks an established root resource ahead of an explicitly configured nested mobile app', async () => {
    const { next, probes } = fixture({
      'resources/build/icon.png': '',
      'apps/mobile/app.json': '{"expo":{"icon":"assets/phone.png"}}',
      'apps/mobile/assets/phone.png': '',
      'docs/public/favicon.png': ''
    })
    expect(await next()).toEqual([{ path: 'resources/build/icon.png', product: '.' }])
    expect(probes).not.toContain('apps/mobile/app.json')
  })

  it.each([
    ['depth', { 'packages/team/app-one/implementation/core/detail/icon.png': '' }],
    ['directory size', oversized('apps/labs/')]
  ] as const)('keeps a validated peer but reports the %s limit on further search', async (_, subtree) => {
    const path = 'apps/desktop/build/icon.png'
    const { next } = fixture({ ...subtree, [path]: '' })
    expect(await next()).toEqual([{ path, product: 'apps/desktop' }])
    await expect(next()).rejects.toThrow(IncompleteDiscovery)
  })

  it.each([
    'resources/icon.png',
    'resources/windows/icon-256.png',
    'resources/app.icns',
    'resources/icon-source/Mark.icon/icon.json',
    'Resources/Windows/Icon-256.png',
    'AppIcon.icns',
    'build/icon.svg',
    '.idea/icon.svg',
    'src/lib/assets/favicon.svg',
    'src/favicon.webp',
    'assets/favicon.png',
    'src-tauri/icons/icon.webp',
    'web/public/favicon.png',
    'build/resources/_common/icons/orchard.png',
    'assets/orchard-brand.png',
    'assets/logo-orchard.png',
    'assets/orchard-app-logo.png',
    'src/orchard-logo.svg',
    'web/public/orchard-logo.svg',
    'src/lib/assets/orchard-logo.svg'
  ])('finds a conventional or project-specific icon at %s', async (path) => {
    expect(await paths({ [path]: '' })).toEqual([path])
  })

  it('does not hide an I/O failure in a directory read behind weaker candidates', async () => {
    const error = new IncompleteDiscovery()
    const reader: IconReader = {
      list: async (directory) => {
        if (!directory) return [{ name: 'apps', isDirectory: true }]
        throw error
      },
      read: async () => null,
      fingerprint: async () => null
    }
    await expect(findIconCandidateGroups(reader, 'orchard').next()).rejects.toBe(error)
  })

  it('finds an application icon composition at a trusted directory without enumerating its layers', async () => {
    const path = 'resources/design/Orchard.icon/icon.json'
    const { collect, listed } = fixture({ [path]: '{}' })
    expect(await collect()).toEqual([path])
    expect(listed).not.toContain('resources/design/Orchard.icon')
  })

  it('ranks a packaged desktop app above a root logo and a website in a monorepo', async () => {
    const files: Files = {
      'package.json': '{"name":"orchard","private":true}',
      'logo.png': '',
      'apps/electron/build/icon.png': '',
      'apps/electron/build/dist/icon.png': '',
      'apps/site/public/favicon.png': '',
      'apps/docs/public/favicon.png': '',
      'packages/demo/build/icon.png': '',
      'icons/icon.png': '',
      'icons/128x128.png': '',
      'packages/module-0/implementation/core/detail/cache-data/project/icon.png': '',
      'internal/typegen/schemas/models/subtypes/thing.ts': ''
    }
    for (let i = 0; i < 40; i++) files['packages/module-' + i + '/package.json'] = '{}'
    const { next, listed, collect, probes } = fixture(files)
    expect(await next()).toEqual([{ path: 'apps/electron/build/icon.png', product: 'apps/electron' }])
    expect(listed).not.toContain('apps/electron/build')
    const rest = await collect()
    expect(rest).toContain('apps/site/public/favicon.png')
    expect(rest).toContain('logo.png')
    expect(rest).not.toContain('apps/electron/build/dist/icon.png')
    expect(probes.length).toBeLessThan(ICON_LIMITS.probes)
  })

  it.each([
    {},
    { devDependencies: { electron: '1' } },
    { build: { arbitrary: true } },
    { devDependencies: { 'electron-builder': '1' }, build: { target: 'web' } }
  ])('does not infer ownership of a bare build directory from %j', async (pkg) => {
    const { next } = fixture({
      'package.json': JSON.stringify(pkg),
      'build/icon.png': '',
      'apps/package.json': '{"private":true,"workspaces":["*"]}',
      'apps/editor/package.json': '{"build":{"icon":"app.png"}}',
      'apps/editor/app.png': ''
    })
    expect(await next()).toEqual([{ path: 'apps/editor/app.png', product: 'apps/editor' }])
  })

  it.each(['apps', 'clients', 'packages'])(
    'recognizes Expo and extension apps with reserved names under %s',
    async (group) => {
      const value = await fixture({
        'build/icon.png': '',
        [group + '/app/app.json']: '{"expo":{"icon":"mark.png"}}',
        [group + '/app/mark.png']: '',
        [group + '/static/manifest.json']: '{"manifest_version":3,"icons":{"48":"mark.png"}}',
        [group + '/static/mark.png']: ''
      }).next()
      expect(value.map((item) => item.product).sort()).toEqual([group + '/app', group + '/static'])
    }
  )

  it('supports static Expo config precedence and limits unwrapped icons to Expo projects', async () => {
    const files = { 'app.json': '{"icon":"a.png"}', 'a.png': '', 'b.png': '' }
    expect(await paths(files)).toEqual([])
    const expo = { ...files, 'package.json': '{"dependencies":{"expo":"1"}}' }
    expect(await paths(expo)).toEqual(['a.png'])
    expect(await paths({ ...expo, 'app.config.json': '{"icon":"b.png"}' })).toEqual(['b.png'])
  })

  it('leaves lower-ranked apps untouched until the root standard resource fails', async () => {
    const files: Files = { 'build/icon.png': '' }
    for (let i = 0; i < ICON_LIMITS.candidates; i++) files['apps/product-' + i + '/build/icon.png'] = ''
    const { next, probes } = fixture(files)
    expect(await next()).toEqual([{ path: 'build/icon.png', product: '.' }])
    expect(probes).not.toContain('apps/product-0/build/icon.png')
    await expect(next()).rejects.toThrow(IncompleteDiscovery)
  })

  it.each(['ios', 'macos'])('keeps independent iOS and %s app catalogs as separate products', async (platform) => {
    const files: Files = {}
    for (const app of ['ios/One', platform + '/Two']) {
      const dir = app + '/Assets.xcassets/AppIcon.appiconset/'
      files[dir + 'Contents.json'] = '{"images":[{"filename":"phone.png"}]}'
      files[dir + 'phone.png'] = ''
    }
    const value = await fixture(files).next()
    expect(value).toHaveLength(2)
    expect(value[0].product).not.toBe(value[1].product)
  })

  it.each<[Files, string, string]>([
    [
      { 'package.json': '{"build":{"directories":{"buildResources":"design"},"linux":{"icon":"custom.png"}}}' },
      'design/custom.png',
      'design/icon.png'
    ],
    [
      { 'electron-builder.yml': 'icon: custom.png\ndirectories:\n  buildResources: build/' },
      'build/custom.png',
      'build/icon.png'
    ],
    [
      { 'electron-builder.yml': 'icon: custom.png\ndirectories:\n  buildResources: build' },
      'custom.png',
      'build/icon.png'
    ]
  ])(
    'uses the configured Builder resource before the default and site icons for %j',
    async (config, path, fallback) => {
      const { next, collect } = fixture({
        ...config,
        [path]: '',
        [fallback]: '',
        'build/icon.png': '',
        'public/favicon.png': ''
      })
      expect(await next()).toEqual([{ path, product: '.' }])
      expect(await collect()).toEqual([fallback, 'public/favicon.png'])
    }
  )

  it('rejects unsafe builder directories before using the resource filename', async () => {
    for (const buildResources of ['/design/', '../design/', '//host/design/', 'design//']) {
      const { collect, probes } = fixture({
        'package.json': JSON.stringify({ build: { directories: { buildResources }, icon: 'custom.png' } }),
        'design/icon.png': '',
        'design/custom.png': ''
      })
      expect(await collect()).toEqual([])
      expect(probes.some((path) => path.endsWith('/custom.png') || path.endsWith('/icon.png'))).toBe(false)
    }
  })

  it('keeps equally near products distinct in the same group even with identical package names', async () => {
    const { next } = fixture({
      'apps/one/package.json': '{"name":"same"}',
      'apps/one/build/icon.png': '',
      'packages/two/package.json': '{"name":"same"}',
      'packages/two/build/icon.png': ''
    })
    expect((await next()).map((item) => item.product).sort()).toEqual(['apps/one', 'packages/two'])
  })

  it('breaks ties by project name and distance, including nested roots', async () => {
    const { next } = fixture({
      'apps/z/build/icon.png': '',
      'apps/orchard/build/icon.png': '',
      'clients/native/apps/alpha/build/icon.png': ''
    })
    for (const product of ['apps/orchard', 'apps/z', 'clients/native/apps/alpha']) {
      expect(await next()).toEqual([{ path: product + '/build/icon.png', product }])
    }
  })

  it('ignores photos, unowned logos, third-party and example assets without traversing their trees', async () => {
    const { collect, probes } = fixture({
      'Orchard.jpg': '',
      'vacation/vacation.jpg': '',
      'screenshots/orchard-logo.png': '',
      'tools/installer/build/icon.png': '',
      'assets/third-party/orchard-icon.png': '',
      'logo.png': '',
      'photo.jpg': '',
      'assets/banner.png': '',
      'assets/vendor/logo.png': '',
      'assets/github-logo.png': '',
      'node_modules/tool/build/icon.png': '',
      'examples/app/build/icon.png': '',
      '__tests__/manifest.json': '{}',
      '.git/modules/test/icon.png': '',
      'dist/public/favicon.png': '',
      'docs/favicon.png': '',
      'vendor/public/favicon.png': ''
    })
    expect(await collect()).toEqual([])
    expect(probes).not.toContain('Orchard.jpg')
    expect(
      probes.some((path) =>
        /^(node_modules|examples|__tests__|\.git|dist|docs|vendor|screenshots|tools)(\/|$)/.test(path)
      )
    ).toBe(false)
  })

  it('groups all declared Tauri variants ahead of the default icon', async () => {
    const icons = ['icons/icon.ico', 'icons/small.png', 'icons/large.png']
    const variants = icons.map((path) => 'src-tauri/' + path)
    const { next } = fixture({
      'src-tauri/tauri.conf.json': JSON.stringify({ bundle: { icon: icons } }),
      ...Object.fromEntries(variants.map((path) => [path, ''])),
      'src-tauri/icons/icon.png': ''
    })
    expect(await next()).toEqual(expect.arrayContaining(variants.map((path) => ({ path, product: '.' }))))
    expect(await next()).toEqual([{ path: 'src-tauri/icons/icon.png', product: '.' }])
  })

  it.each<[string, Files, string]>([
    ['Electron YAML', { 'electron-builder.yml': 'icon: ./res/desktop.png' }, 'res/desktop.png'],
    ['Electron resources', { 'electron-builder.yaml': 'directories:\n  buildResources: design' }, 'design/icon.png'],
    ['Expo', { 'app.json': '{"expo":{"icon":"./assets/mobile.jpg"}}' }, 'assets/mobile.jpg'],
    [
      'iOS',
      { 'ios/Runner/Assets.xcassets/AppIcon.appiconset/Contents.json': '{"images":[{"filename":"Default.png"}]}' },
      'ios/Runner/Assets.xcassets/AppIcon.appiconset/Default.png'
    ],
    ['Android', {}, 'android/app/src/main/res/mipmap-xxxhdpi/ic_launcher.webp'],
    ['Next.js', {}, 'src/app/icon.png'],
    ['VS Code', { 'package.json': '{"engines":{"vscode":"*"},"icon":"media/editor.png"}' }, 'media/editor.png'],
    ['Web Manifest', { 'static/site.webmanifest': '{"icons":[{"src":"/img/website.png"}]}' }, 'static/img/website.png'],
    ['HTML link', { 'index.html': '<link rel="shortcut icon" href="./other.png?v=2">' }, 'other.png']
  ])('recognizes %s', async (_platform, declarations, expected) => {
    expect(await paths({ ...declarations, [expected]: '' })).toEqual([expected])
  })

  it('probes a missing desktop path only once before following independent fallbacks', async () => {
    const { next, probes } = fixture({
      'package.json': '{"build":{"icon":"absent.png"}}',
      'favicon.png': ''
    })
    expect(await next()).toEqual([{ path: 'favicon.png', product: '.' }])
    expect(probes.filter((path) => path === 'absent.png')).toHaveLength(1)
  })

  it('reads a shared Vite manifest once and resolves its icons against each referring site', async () => {
    const { collect, reads } = fixture({
      'package.json': '{"devDependencies":{"vite":"1"}}',
      'index.html': '<link rel="manifest" href="./public/manifest.json"><link rel="manifest" href="/manifest.json">',
      'src/index.html': '<link rel="manifest" href="/manifest.json">',
      'public/manifest.json': '{"icons":[{"src":"/mark.png"}]}',
      'public/mark.png': '',
      'mark.png': ''
    })
    expect((await collect()).sort()).toEqual(['mark.png', 'public/mark.png'])
    expect(reads.filter((path) => path === 'public/manifest.json')).toHaveLength(1)
  })

  it('ranks Vite public root links above an old favicon without guessing for other sites', async () => {
    const files = {
      'package.json': '{"devDependencies":{"vite":"1"}}',
      'index.html': '<link rel="icon" href="/brand.png?v=2">',
      'public/brand.png': '',
      'public/favicon.png': ''
    }
    expect(await fixture(files).next()).toEqual([{ path: 'public/brand.png', product: '.' }])
    expect(await paths({ ...files, 'package.json': '{}' })).toEqual(['public/favicon.png'])
  })

  it.each(['index.html', 'src/index.html'])('does not resolve links from %s as the child app', async (page) => {
    const { next, probes } = fixture({
      [page]: '<link rel="manifest" href="/apps/account/manifest.json"><link rel="icon" href="/apps/account/mark.png">',
      'apps/account/package.json': '{"name":"account"}',
      'apps/account/manifest.json': '{"icons":[{"src":"/mark.png"}]}',
      'apps/account/mark.png': '',
      'mark.png': ''
    })
    expect(await next()).toEqual([{ path: 'apps/account/mark.png', product: 'apps/account' }])
    expect(probes).not.toContain('mark.png')
  })

  it('keeps Vite source links and confines a linked public manifest to its site', async () => {
    const { collect, probes } = fixture({
      'apps/web/package.json': '{"dependencies":{"vite":"1"}}',
      'apps/web/index.html':
        '<link rel="manifest" href="/meta/site.json"><link rel="icon" href="/src/mark.png">' +
        '<link rel="icon" href="./a.png"><link rel="icon" href="//host/bad.png">',
      'apps/web/src/mark.png': '',
      'apps/web/a.png': '',
      'apps/web/public/a.png': '',
      'apps/web/public/meta/site.json': '{"icons":[{"src":"s.png"},{"src":"/l.png"},{"src":"../../escape.png"}]}',
      'apps/web/public/meta/s.png': '',
      'apps/web/public/l.png': '',
      'apps/web/escape.png': ''
    })
    expect((await collect()).sort()).toEqual([
      'apps/web/a.png',
      'apps/web/public/l.png',
      'apps/web/public/meta/s.png',
      'apps/web/src/mark.png'
    ])
    expect(probes).not.toContain('apps/web/escape.png')
    expect(probes.some((path) => path.includes('bad.png'))).toBe(false)
  })

  it('does not mount an independent public application', async () => {
    const { collect, probes } = fixture({
      'package.json': '{"devDependencies":{"vite":"1"}}',
      'index.html':
        '<link rel="icon" href="/brand.png"><link rel="manifest" href="/meta.json"><link rel="icon" href="/public/x.png">',
      'public/x.png': '',
      'public/package.json': '{"name":"other"}',
      'public/brand.png': '',
      'public/meta.json': '{"icons":[{"src":"brand.png"}]}'
    })
    expect(await collect()).toEqual([])
    expect(probes).not.toContain('public/brand.png')
    expect(probes).not.toContain('public/meta.json')
  })

  it('groups variants within the site and follows only one manifest hop', async () => {
    const { next, collect, probes } = fixture({
      'public/index.html': '<link rel="manifest" href="/meta/pwa.json">',
      'public/meta/pwa.json': '{"icons":[{"src":"s.png"},{"src":"/large.png"}],"manifest":"second.json"}',
      'public/meta/s.png': '',
      'public/large.png': '',
      'public/meta/second.json': '{"icons":[{"src":"hidden.png"}]}',
      'public/meta/hidden.png': ''
    })
    const variants = await next()
    expect(variants.map((item) => item.path).sort()).toEqual(['public/large.png', 'public/meta/s.png'])
    expect(variants[0].product).toBe(variants[1].product)
    expect(await collect()).toEqual([])
    expect(probes).not.toContain('public/meta/second.json')
  })

  it('does not probe dynamic, external, absolute, excluded or encoded declarations', async () => {
    const invalid = [
      '../escape.png',
      '/absolute.png',
      'C:/drive.png',
      '\\\\host\\share.png',
      'data:image/png',
      'file:///host.png',
      'https://host/icon.png',
      '//host/network.png',
      '%2e%2e/escape.png',
      '${env.HOME}/private.png',
      'docs/logo.png',
      'file:/../bait.png',
      '%2e/../bait.png'
    ]
    const { collect, probes } = fixture({
      'tauri.conf.json': JSON.stringify({ bundle: { icon: invalid } }),
      'public/index.html': '<link rel="icon" href="//evil/x.png"><link rel="manifest" href="%2f%2fhost/manifest.json">',
      'index.html': '<base href="https://remote/"><link rel="icon" href="bait.png">',
      'bait.png': '',
      'public/favicon.png': ''
    })
    expect(await collect()).toEqual(['public/favicon.png'])
    expect(probes.some((path) => /escape|absolute|drive|file:|data:|host|HOME|evil|bait|docs|%2f/.test(path))).toBe(
      false
    )
  })

  it('ignores malformed, oversized, aliased, tagged and over-nested data while preserving independent fallbacks', async () => {
    for (const [declaration, content] of [
      ['electron-builder.yml', 'path: &data bad.png\nicon: *data'],
      ['electron-builder.yml', 'icon: !include bad.png'],
      ['electron-builder.yml', 'icon: bad.png\nx: !untrusted text'],
      ['electron-builder.yml', 'icon: bad.png\nx: ' + '['.repeat(17) + ']'.repeat(17)],
      ['package.json', '{"build":{"icon":"bad.png"}} trailing'],
      ['package.json', JSON.stringify({ build: { icon: 'bad.png' }, x: ' '.repeat(ICON_LIMITS.declarationBytes) })],
      ['package.json', '{"build":{"icon":"bad.png"},"x":' + '['.repeat(17) + ']'.repeat(17) + '}']
    ]) {
      expect(await paths({ [declaration]: content, 'bad.png': '', 'build/icon.png': '' })).toEqual(['build/icon.png'])
    }
  })

  it('ignores zero-cost YAML aliases and icon markup in inert HTML', async () => {
    expect(
      await paths({
        'electron-builder.yml': 'icon: bad.png\nunused: &empty []\ncopy: *empty',
        'index.html':
          '<iframe><link rel="icon" href="bad.png"></iframe><noembed><link rel="icon" href="bad.png"></noembed>',
        'bad.png': '',
        'public/favicon.png': ''
      })
    ).toEqual(['public/favicon.png'])
  })

  it('reports incomplete instead of silently selecting a prefix when a declaration has too many candidates', async () => {
    const images = Array.from({ length: ICON_LIMITS.candidates + 1 }, (_, i) => 'images/' + i + '.png')
    const files = Object.fromEntries(images.map((path) => [path, '']))
    files['tauri.conf.json'] = JSON.stringify({ bundle: { icon: images } })
    await expect(fixture(files).collect()).rejects.toThrow(IncompleteDiscovery)
  })
})
