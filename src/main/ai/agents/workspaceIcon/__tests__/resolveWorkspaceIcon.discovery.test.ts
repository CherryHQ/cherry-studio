import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import sharp from 'sharp'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import * as files from '../iconFiles'
import { inspectIconRoot } from '../iconFiles'
import { resolveWorkspaceIcon } from '../resolveWorkspaceIcon'

describe('workspace icon discovery on disk', () => {
  let directory: string
  let icon: Buffer

  beforeEach(async () => {
    directory = await realpath(await mkdtemp(join(tmpdir(), 'workspace-icon-')))
    icon = await sharp({ create: { width: 128, height: 128, channels: 4, background: '#45678980' } })
      .png()
      .toBuffer()
  })

  afterEach(async () => {
    await rm(directory, { force: true, recursive: true })
  })

  async function put(name: string, value: Buffer | string = icon) {
    const path = join(directory, name)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, value)
  }

  async function discover(lockedPath?: string) {
    const signal = new AbortController().signal
    const root = await inspectIconRoot(directory, signal)
    expect(root).not.toBeNull()
    return resolveWorkspaceIcon(root!, signal, 0, lockedPath)
  }

  it('honors a locked file without substituting another image when it becomes unusable', async () => {
    const path = 'custom/mark.png'
    await put('build/icon.png')
    expect(await discover(path)).toEqual({ status: 'missing' })
    await put(path)
    expect(await discover(path)).toMatchObject({ status: 'found', path })
    await put(path, 'corrupt')
    expect(await discover(path)).toEqual({ status: 'missing' })
    await put(path)
    await put('custom/.git', 'gitdir: ../other')
    expect(await discover(path)).toEqual({ status: 'missing' })
    expect(await discover()).toMatchObject({ status: 'found', path: 'build/icon.png' })
  })

  it.each([
    ['electron-builder.yml', 'productName: Workbench\nfiles: [dist/**]'],
    [
      'package.json',
      '{"devDependencies":{"electron-builder":"1"},"build":{"productName":"Workbench","files":["dist/**"]}}'
    ]
  ])('uses the desktop build icon when %s leaves the app ID implicit', async (config, contents) => {
    await put('build/icon.png')
    await put('mobile/app.json', '{"expo":{"icon":"phone.png"}}')
    await put('mobile/phone.png')
    expect(await discover()).toMatchObject({ status: 'found', path: 'mobile/phone.png' })
    await put(config, contents)
    expect(await discover()).toMatchObject({ status: 'found', path: 'build/icon.png' })
  })

  it.each([
    ['electron-builder.yml', 'icon: custom.png', 'build'],
    ['package.json', '{"build":{"linux":{"icon":"custom.png"},"directories":{"buildResources":"design"}}}', 'design']
  ])('resolves the Builder resource before its same-named root fallback in %s', async (file, config, folder) => {
    await put(file, config)
    await put('custom.png')
    expect(await discover()).toMatchObject({ status: 'found', path: 'custom.png' })
    const path = folder + '/custom.png'
    await put(path, await sharp(icon).resize(64, 64).png().toBuffer())
    expect(await discover()).toMatchObject({ status: 'found', path })
  })

  it('keeps the standard Electron icon when a higher-ranked declaration is corrupt', async () => {
    await put('package.json', JSON.stringify({ build: { icon: 'invalid.png' } }))
    await put('invalid.png', 'not an image')
    await put('build/icon.png')
    await put('public/favicon.png')
    const result = await discover()
    expect(result).toMatchObject({ status: 'found', path: 'build/icon.png' })
    if (result.status === 'found') {
      expect(await sharp(result.thumbnail).metadata()).toMatchObject({
        format: 'webp',
        width: 64,
        height: 64,
        hasAlpha: true
      })
    }
  })

  it('chooses an app over a docs site and refuses to guess between sibling products', async () => {
    await put('docs/public/favicon.png')
    await put('apps/electron/build/icon.png')
    await put('apps/site/public/favicon.png')
    expect(await discover()).toMatchObject({ status: 'found', path: 'apps/electron/build/icon.png' })
    await put('apps/desktop/build/icon.png')
    expect(await discover()).toEqual({ status: 'ambiguous' })
  })

  it('looks through team manifests and bare build directories to find peer applications', async () => {
    await put('apps/a/package.json', '{"private":true,"workspaces":["*"]}')
    await put('apps/a/build/log.txt', '')
    for (const team of ['a', 'b']) {
      const prefix = 'apps/' + team + '/app/'
      await put(prefix + 'package.json', '{"build":{"icon":"mark.png"}}')
      await put(prefix + 'mark.png')
      if (team === 'a') expect(await discover()).toMatchObject({ status: 'found', path: prefix + 'mark.png' })
    }
    expect(await discover()).toEqual({ status: 'ambiguous' })
  })

  const launcher = 'src/main/res/mipmap-hdpi/ic_launcher.png'

  it.each(['', 'android/', 'apps/mobile/android/'])('keeps Android modules distinct in /%s', async (base) => {
    if (base) {
      if (base.startsWith('apps/')) await put('apps/mobile/package.json', '{"name":"mobile"}')
      await put(base + 'settings.gradle.kts', 'include(":app", ":companion")')
      await put(base + 'tooling/build/icon.png')
    }
    for (const name of ['app', 'companion']) {
      const prefix = base + name + '/'
      await put(prefix + 'build.gradle.kts', 'plugins { id("com.android.application") }')
      await put(prefix + 'src/main/AndroidManifest.xml', '<manifest/>')
      await put(prefix + launcher)
      if (name === 'app') expect(await discover()).toMatchObject({ status: 'found', path: prefix + launcher })
    }
    expect(await discover()).toEqual({ status: 'ambiguous' })
  })

  it('retains the conventional launcher when app has no Gradle build file', async () => {
    await put('android/settings.gradle', 'include(":app")')
    await put('android/app/' + launcher)
    expect(await discover()).toMatchObject({ status: 'found', path: 'android/app/' + launcher })
  })

  async function addTauri(name: string) {
    await put(name + '/tauri.conf.json', '{"bundle":{"icon":"icons/custom.png"}}')
    await put(name + '/icons/custom.png')
  }

  it.each([
    ['apps/src-tauri', 'apps/other', false],
    ['app', 'desktop', false],
    ['src-tauri', 'desktop', true]
  ] as const)('keeps Tauri products %s and %s distinct until one fails to decode', async (first, second, packaged) => {
    if (packaged) {
      await put('package.json', '{"workspaces":["src-tauri","desktop"]}')
      for (const name of [first, second]) await put(name + '/package.json', JSON.stringify({ name }))
    }
    await addTauri(first)
    await addTauri(second)
    expect(await discover()).toEqual({ status: 'ambiguous' })
    await put(first + '/icons/custom.png', 'corrupt')
    expect(await discover()).toMatchObject({ status: 'found', path: second + '/icons/custom.png' })
  })

  it.each([true, false])('finds Tauri in a parent package (independent child %s)', async (independent) => {
    await put('apps/editor/package.json', independent ? '{"name":"editor"}' : '{"workspaces":["packages/*"]}')
    if (independent) await put('apps/editor/src-tauri/package.json', '{"name":"child"}')
    await addTauri('apps/editor/src-tauri')
    expect(await discover()).toMatchObject({ status: 'found', path: 'apps/editor/src-tauri/icons/custom.png' })
  })

  it.each(['App', 'ios'])('ranks a direct Apple catalog under %s alongside its peer', async (app) => {
    const catalog = 'Assets.xcassets/AppIcon.appiconset/'
    const addApp = async (name: string) => {
      await put(name + '/' + catalog + 'Contents.json', '{"images":[{"filename":"mark.png"}]}')
      await put(name + '/' + catalog + 'mark.png')
    }
    await addApp(app)
    expect.soft(await discover()).toMatchObject({ status: 'found', path: app + '/' + catalog + 'mark.png' })
    await addApp('macos')
    expect(await discover()).toEqual({ status: 'ambiguous' })
  })

  it('does not let a corrupt sibling promote a bare build fallback', async () => {
    await put('apps/editor/package.json', '{"build":{"icon":"editor.png"}}')
    await put('apps/editor/editor.png')
    await put('build/icon.png')
    await put('src-tauri/icons/icon.png', 'corrupt')
    expect(await discover()).toMatchObject({ status: 'found', path: 'apps/editor/editor.png' })
  })

  const project = (path: string) =>
    '<Project><PropertyGroup><ApplicationIcon>' + path + '</ApplicationIcon></PropertyGroup></Project>'

  it.each([
    ['', 'sln'],
    ['src/', 'sln'],
    ['src/', 'slnx']
  ])('finds .NET app siblings in /%s with a %s solution', async (prefix, extension) => {
    await put(prefix + 'App/App.csproj', project('design/mark.png'))
    await put(prefix + 'App/design/mark.png')
    if (prefix) expect(await discover()).toEqual({ status: 'missing' })
    await put('Workbench.' + extension, '')
    expect(await discover()).toMatchObject({ status: 'found', path: prefix + 'App/design/mark.png' })
    await put(prefix + 'Desktop/Desktop.csproj', project('design/mark.png'))
    await put(prefix + 'Desktop/design/mark.png')
    expect(await discover()).toEqual({ status: 'ambiguous' })
  })

  it.each(['', 'src/'])('deduplicates shared .NET icons but keeps %sBeta.csproj independent', async (prefix) => {
    await put('Alpha.csproj', project('small.png'))
    await put('Shared.csproj', project('small.png'))
    await put('small.png', await sharp(icon).resize(16).png().toBuffer())
    expect(await discover()).toMatchObject({ status: 'found', path: 'small.png' })
    await put(prefix + 'Beta.csproj', project('large.png'))
    await put(prefix + 'large.png')
    expect(await discover()).toEqual({ status: 'ambiguous' })
  })

  it('picks the better manifest variant across 20 shuffled enumerations on disk', async () => {
    await put('apps/web/public/manifest.json', '{"icons":[{"src":"a.png"},{"src":"z.png"}]}')
    await put('apps/web/public/a.png', await sharp(icon).resize(16).png().toBuffer())
    await put('apps/web/public/z.png')
    await put('apps/other/public/favicon.png')
    const original = files.iconFiles
    let seed = 1
    using order = vi.spyOn(files, 'iconFiles')
    order.mockImplementation((root, signal) => {
      const source = original(root, signal)
      return {
        ...source,
        async list(path) {
          const entries = await source.list(path)
          for (let i = entries.length - 1; i > 0; i--) {
            seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
            const j = seed % (i + 1)
            ;[entries[i], entries[j]] = [entries[j], entries[i]]
          }
          return entries
        }
      }
    })
    for (let i = 1; i <= 20; i++) {
      seed = i
      expect(await discover()).toMatchObject({ status: 'found', path: 'apps/web/public/z.png' })
    }
  })

  it('keeps web manifests in public directories with their owning application', async () => {
    for (const [product, manifest] of [
      ['one', 'manifest.json'],
      ['two', 'manifest.webmanifest']
    ]) {
      await put('apps/' + product + '/package.json', '{"private":true}')
      await put('apps/' + product + '/public/' + manifest, '{"icons":[{"src":"mark.png"}]}')
      await put('apps/' + product + '/public/mark.png')
    }
    expect(await discover()).toEqual({ status: 'ambiguous' })
  })

  it('ignores nested checkouts and reports a truncated search as incomplete', async () => {
    await put('apps/other/.git', 'gitdir: ../repo')
    await put('apps/other/build/icon.png')
    expect(await discover()).toEqual({ status: 'missing' })
    await Promise.all(Array.from({ length: 129 }, (_, index) => put('packages/' + index + '.txt', '')))
    expect(await discover()).toEqual({ status: 'incomplete' })
  })
})
