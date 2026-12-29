import { describe, expect, it, vi } from 'vitest'

import {
  declarationReader,
  parseIconDeclaration,
  readAppDeclarations,
  readDotNetDeclarations,
  readSiteDeclarations,
  readSourceSiteDeclarations
} from '../declarations'
import { DirectoryScanLimit, ICON_LIMITS, type IconReader } from '../types'

function fixture(files: Record<string, string>) {
  const reader: IconReader = {
    list: vi.fn(async () => []),
    fingerprint: async (path) => (Object.hasOwn(files, path) ? path : null),
    async read(path, maxBytes) {
      const source = Object.hasOwn(files, path) ? Buffer.from(files[path]) : undefined
      return source && source.byteLength <= maxBytes ? { bytes: source, fingerprint: path } : null
    }
  }
  return declarationReader(reader)
}

describe('source site declarations', () => {
  it.each(['app/routes/__root.tsx', 'src/routes/__root.tsx'])(
    'reads only a TanStack route’s head and shell in %s',
    async (entry) => {
      const reader = fixture({
        ['site/' + entry]: `
          import { createRootRouteWithContext as defineRoot } from '@tanstack/react-router'
          function Unused() { return <link rel="icon" href="/unused.png" /> }
          const Shell = () => <html><head><link rel="icon" href="/shell.png" /></head></html>
          export const Route = defineRoot<Context>()({
            head: () => ({ links: [{ rel: 'shortcut icon', href: '/branding/mark.png?v=1' }] }),
            shellComponent: Shell
          })
          const other = { links: [{ rel: 'icon', href: '/unused.png' }] }
        `,
        'site/public/branding/mark.png': ''
      })
      const names = new Set([entry.split('/')[0], 'public'])
      expect(await readSourceSiteDeclarations(reader, 'site', names, { hasVite: true })).toEqual(
        new Set(['site/public/branding/mark.png', 'site/shell.png'])
      )
      expect(reader.list).not.toHaveBeenCalled()
    }
  )

  it.each(['app/root.tsx', 'src/root.tsx'])(
    'reads Remix link lists, Layout and the default export in %s',
    async (entry) => {
      const reader = fixture({
        [entry]: `
          export const links: LinksFunction = () => [{ href: './mark.png', rel: 'apple-touch-icon' }]
          export function Helper() { return <link rel="icon" href="/unused.png" /> }
          export function Layout() { return <link rel="icon" href="/layout.png" /> }
          export default function Root() { return <html><head><link rel={'icon'} href="/tab.png" /></head></html> }
        `,
        'public/mark.png': '',
        'public/tab.png': ''
      })
      expect(await readSourceSiteDeclarations(reader, '', new Set([entry.split('/')[0], 'public']), {})).toEqual(
        new Set(['public/mark.png', 'public/tab.png', 'layout.png'])
      )
    }
  )

  it('ignores inert JSX, comments, strings, templates, overrides, dynamic attributes and invalid URLs', async () => {
    const reader = fixture({
      'app/root.tsx': [
        '// <link rel="icon" href="/comment.png"/>',
        'const sample = \'<link rel="icon" href="/string.png"/>\'',
        'const template = `<link rel="icon" href="/template.png"/>`',
        "const unrelated = { links: [{ rel: 'icon', href: '/unused.png' }] }",
        "export const links = () => [{ rel: 'icon', href: remote }, { rel: 'icon', href: '/overridden.png', ...external }]",
        'export default function Root() { return <html><head>',
        '<script>{\'<link rel="icon" href="/script.png"/>\'}</script>',
        '<template><link rel="icon" href="/template-element.png" /></template>',
        '<link rel="icon" href={remote} />',
        '<link rel="icon" href={`/dynamic.png`} />',
        '<span>{`${<link rel="icon" href="/interpolated.png" />}`}</span>',
        '<link rel="icon" href="/spread.png" {...props} />',
        '<link rel="icon" href="//host/remote.png" />',
        '<link rel="icon" href="https://host/remote.png" />',
        '<link rel="icon" href="/../outside.png" />',
        '<link rel="icon" href="/%2e%2e/outside.png" />',
        '<link rel="icon" href="/static.png" />',
        '</head></html> }'
      ].join('\n')
    })
    expect(await readSourceSiteDeclarations(reader, '', new Set(['app']), {})).toEqual(new Set(['static.png']))
  })

  it('reads only statically returned JSX from the referenced root component', async () => {
    const reader = fixture({
      'app/root.tsx': [
        "function Unused() { return <link rel='icon' href='/unused.png' /> }",
        'function Root() {',
        '  return <>',
        "    {flag && <link rel='icon' href='/logical.png' />}",
        "    {flag ? <link rel='icon' href='/yes.png' /> : <link rel='icon' href='/no.png' />}",
        "    {entries.map(() => <link rel='icon' href='/callback.png' />)}",
        "    <div render={() => <link rel='icon' href='/attr.png' />} />",
        "    {/* <link rel='icon' href='/comment.png' /> */}",
        "    {<link rel='icon' href='/static.png' />}",
        '  </>',
        '}',
        'export default Root'
      ].join('\n')
    })
    expect(await readSourceSiteDeclarations(reader, '', new Set(['app']), {})).toEqual(new Set(['static.png']))
  })

  it('reads static Next metadata and page document links', async () => {
    const reader = fixture({
      'src/app/layout.tsx': [
        "export const metadata: Metadata = { icons: { icon: ['/mark.png', { url: '/alternate.svg' }], apple: '/apple.png' } } satisfies Metadata",
        "const other = { icons: '/irrelevant.png' }"
      ].join('\n'),
      'src/pages/_document.tsx': "export default () => <Head><link href='/document.png' rel='icon'/></Head>",
      'public/mark.png': '',
      'public/alternate.svg': '',
      'public/apple.png': '',
      'public/document.png': ''
    })
    expect(await readSourceSiteDeclarations(reader, '', new Set(['src', 'public']), { hasNext: true })).toEqual(
      new Set(['public/mark.png', 'public/alternate.svg', 'public/apple.png', 'public/document.png'])
    )
  })

  it.each([
    ['index.html', true, true, ['local.png', 'public/icon.png']],
    ['src/index.html', true, true, ['src/local.png', 'public/icon.png']],
    ['src/index.html', true, false, ['src/local.png']],
    ['src/index.html', false, true, ['src/local.png']]
  ] as const)(
    'resolves BASE_URL in %s only with Vite (%s) and owned public assets (%s)',
    async (page, hasVite, ownsPublic, expected) => {
      const href = page === 'index.html' ? '%BASE_URL%/icon.png?v=1' : '%BASE_URL%icon.png'
      const reader = fixture({
        [page]: `<link rel="icon" href="./local.png"><link rel="icon" href="${href}"><link rel="icon" href="%BAD%unresolved.png">`,
        'public/icon.png': ''
      })
      const names = new Set(['src'])
      if (ownsPublic) names.add('public')
      const result =
        page === 'index.html'
          ? await readSiteDeclarations(reader, '', new Set([page]), { hasVite, names })
          : await readSourceSiteDeclarations(reader, '', names, { hasVite })
      expect(result).toEqual(new Set<string>(expected))
    }
  )

  it('ignores a declared icon path whose root directory belongs to another product', async () => {
    const reader = fixture({
      'app/root.tsx':
        "export default () => <><link rel='icon' href='/src/other.png'/><link rel='icon' href='/mine.png'/></>",
      'src/other.png': ''
    })
    expect(await readSourceSiteDeclarations(reader, '', new Set(['app']), {})).toEqual(new Set(['mine.png']))
  })

  it('ignores source links when a JSX base overrides their URL origin', async () => {
    const reader = fixture({
      'app/root.tsx':
        "export default () => <head><base href='https://host/'/><link rel='icon' href='/bait.png'/></head>"
    })
    expect(await readSourceSiteDeclarations(reader, '', new Set(['app']), {})).toEqual(new Set())
  })
})

describe('.NET application icon declarations', () => {
  it('reads literal properties relative to the project directory without extra enumeration', async () => {
    const reader = fixture({
      'src/Desktop.csproj':
        '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><ApplicationIcon>res\\App.ico</ApplicationIcon></PropertyGroup></Project>'
    })
    expect(await readDotNetDeclarations(reader, 'src', new Set(['Desktop.csproj', 'unrelated.txt']))).toEqual([
      { path: 'src/res/App.ico', product: 'src/Desktop.csproj' }
    ])
    expect(reader.list).not.toHaveBeenCalled()
  })

  const project = (content: string) => '<Project>' + content + '</Project>'
  const group = (content: string) => '<PropertyGroup>' + content + '</PropertyGroup>'
  const applicationIcon = (content: string) => '<ApplicationIcon>' + content + '</ApplicationIcon>'
  const valid = project(group(applicationIcon('local.png')))

  it.each([
    ['XML comment', project(group('<!--' + applicationIcon('comment.png') + '-->'))],
    ['item instead of property', project('<ItemGroup>' + applicationIcon('item.png') + '</ItemGroup>')],
    [
      'group condition',
      project('<PropertyGroup Condition="true">' + applicationIcon('conditional.png') + '</PropertyGroup>')
    ],
    ['property condition', project(group('<ApplicationIcon Condition="true">conditional.png</ApplicationIcon>'))],
    ['dynamic property', project(group(applicationIcon('$(Assets)/expanded.png')))],
    ['outside path', project(group(applicationIcon('..\\escape.png')))],
    ['external URL', project(group(applicationIcon('https://host/remote.png')))],
    ['nonliteral content', project(group(applicationIcon('before<Node />after.png')))],
    ['external entity declaration', '<!DOCTYPE Project SYSTEM "https://host/schema">' + valid],
    ['leading garbage', 'garbage' + valid],
    ['trailing garbage', valid + 'garbage'],
    ['mismatched tag', valid.replace('</PropertyGroup>', '</ItemGroup>')],
    ['multiple roots', valid + '<Other />'],
    ['malformed attributes', valid.replace('<Project>', '<Project Broken=>')],
    ['non-project root', '<Other>' + valid + '</Other>']
  ])('ignores %s', async (_label, xml) => {
    const reader = fixture({ 'App.csproj': xml })
    expect(await readDotNetDeclarations(reader, '', new Set(['App.csproj']))).toEqual([])
  })
})

describe('application declaration boundaries', () => {
  it('keeps root desktop declarations when a nested Tauri listing cannot be completed', async () => {
    const reader = fixture({
      'package.json': '{"build":{"icon":"root.png","directories":{"buildResources":"res"}}}',
      'src-tauri/tauri.conf.json': '{"bundle":{"icon":["nested.png"]}}'
    })
    reader.list = vi.fn(async () => {
      throw new DirectoryScanLimit()
    })
    const app = await readAppDeclarations(reader, '', new Set(['package.json', 'src-tauri']))
    expect(app.desktopImages).toEqual(new Set(['root.png']))
    expect(app.resources).toContain('res/icon.png')
  })

  it('expands a Builder Icon Composer bundle once under the resource directory', async () => {
    const reader = fixture({
      'app/electron-builder.yml': 'mac:\n  icon: Studio.icon',
      'app/build/Studio.icon/icon.json': '{}',
      'app/Studio.icon/icon.json': '{}'
    })
    const app = await readAppDeclarations(reader, 'app')
    expect(app.desktopImages).toEqual(new Set(['app/build/Studio.icon/icon.json']))
  })

  it('applies byte and nesting limits to valid JSON already read from a bundle', () => {
    const valid = '{"image":"local.png"}'
    expect(parseIconDeclaration('icon.json', Buffer.from(valid))).toEqual({ image: 'local.png' })
    expect(parseIconDeclaration('icon.json', Buffer.from(valid.padEnd(ICON_LIMITS.declarationBytes + 1)))).toEqual({})
    expect(
      parseIconDeclaration('icon.json', Buffer.from('{"nested":' + '['.repeat(17) + '0' + ']'.repeat(17) + '}'))
    ).toEqual({})
  })
})
