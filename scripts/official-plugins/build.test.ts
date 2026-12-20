import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, it, onTestFinished } from 'vitest'

import { buildPlugin } from './build'
import { packageDirectory } from './package'
import { generateSchemas } from './schemas'

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'plugin-build-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

it('builds the reviewed GitHub sources with local utilities and external host dependencies', async () => {
  const dir = tempDir()
  const output = join(dir, 'build')
  await buildPlugin('plugins/github', output)
  const packed = packageDirectory(output, dir)
  const manifest = readFileSync('plugins/github/plugin.json')
  expect(readFileSync(join(output, 'plugin.json'))).toEqual(manifest)
  const { name, version } = JSON.parse(manifest.toString())
  expect(packed.path).toBe(join(dir, `${name}-${version}.cherry`))
  const read = (file: string) => readFileSync(join(output, 'com.cherryai.studio', file), 'utf8')
  const ui = read('ui/index.mjs')
  const server = read('server/index.mjs')
  for (const code of [server, ui]) {
    expect(code).not.toContain('builtin.github')
    expect(code).toContain(name)
    expect(code).toContain(version)
    expect(code).not.toContain('@cherrystudio/plugin-vcs/contract')
  }
  expect(server).toContain('vcs.repository')
  expect(server).toContain('@cherrystudio/plugin-sdk/server')
  expect(ui).toContain('@cherrystudio/plugin-sdk/ui')
  expect(ui).toContain('@cherrystudio/ui')
  expect(ui).not.toContain('node:')
  const css = read('ui/styles.css')
  expect(css).toContain(`@scope ([data-cherry-plugin="${name}"])`)
  expect(css).toContain('max-width: 130px')
  expect(css).toContain('.bg-warning-subtle')
  for (const utility of ['animate-in', 'fade-in-0', 'slide-in-from-right-4', 'slide-in-from-top-1', 'zoom-in-50']) {
    expect(css).toContain(`.motion-safe\\:${utility}`)
  }
  expect(css).toContain('@keyframes enter')
  expect(css).not.toContain('box-sizing: border-box')
}, 60000)

it('blocks renderer Node imports, private SDK access and undeclared provider contracts before emitting files', async () => {
  const dir = tempDir()
  const output = join(dir, 'out')
  mkdirSync(join(dir, 'src/ui'), { recursive: true })
  writeFileSync(join(dir, 'package.json'), '{"name":"sample"}')
  writeFileSync(join(dir, 'src/ui/styles.css'), '.sample { color: red }')
  writeFileSync(join(dir, 'plugin.json'), generateSchemas().get('examples/minimal.json')!)
  writeFileSync(join(dir, 'src/identity.ts'), 'export const pluginIdentity = { id: "builtin.sample" }')
  for (const id of [
    'node:fs',
    '@cherrystudio/plugin-sdk/host',
    '@cherrystudio/plugin-vcs/contract',
    '@cherrystudio/plugin-vcs/server',
    '@cherrystudio/plugin-vcs/ui',
    '@cherrystudio/plugin-vcs/src/contract'
  ]) {
    writeFileSync(
      join(dir, 'src/ui/index.ts'),
      `import * as dep from '${id}'; import {pluginIdentity} from '../identity'; export default {dep,pluginIdentity}`
    )
    await expect(buildPlugin(dir, output)).rejects.toThrow(`Unsupported ui import: ${id}`)
    expect(existsSync(output)).toBe(false)
  }
  writeFileSync(
    join(dir, 'src/ui/index.ts'),
    `import {pluginIdentity} from '../identity'; export default {pluginIdentity, load: (path) => import(/* @vite-ignore */path)}`
  )
  await expect(buildPlugin(dir, output)).rejects.toThrow('Unexpected dynamic import')
  expect(existsSync(output)).toBe(false)
}, 30000)

it('bundles a declared peer export without admitting its private dependencies', async () => {
  const dir = tempDir()
  const peer = join(dir, 'node_modules/@cherrystudio/plugin-sample')
  const output = join(dir, 'out')
  mkdirSync(join(peer, 'src/contract'), { recursive: true })
  mkdirSync(join(dir, 'src/ui'), { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ dependencies: { '@cherrystudio/plugin-sample': '^1' } }))
  writeFileSync(join(peer, 'package.json'), JSON.stringify({ exports: { './contract': './src/contract/index.js' } }))
  writeFileSync(join(dir, 'plugin.json'), generateSchemas().get('examples/minimal.json')!)
  writeFileSync(join(dir, 'src/identity.ts'), 'export const pluginIdentity = {}')
  writeFileSync(join(dir, 'src/ui/styles.css'), '.sample { color: red }')
  writeFileSync(
    join(dir, 'src/ui/index.ts'),
    `
    import { pluginIdentity } from '../identity'
    import { token } from '@cherrystudio/plugin-sample/contract'
    export default { pluginIdentity, token }
  `
  )
  writeFileSync(join(peer, 'src/server.js'), 'export const token = "private"')
  const entry = join(peer, 'src/contract/index.js')
  writeFileSync(entry, 'export { token } from "../server.js"')
  await expect(buildPlugin(dir, output)).rejects.toThrow(/outside plugin source|outside contract/)
  expect(existsSync(output)).toBe(false)
  writeFileSync(entry, 'export { defineUiPlugin as token } from "@cherrystudio/plugin-sdk/ui"')
  await expect(buildPlugin(dir, output)).rejects.toThrow('Unsupported contract import')
  writeFileSync(entry, 'export const token = "sample.public"')
  await buildPlugin(dir, output)
  expect(readFileSync(join(output, 'com.cherryai.studio/ui/index.mjs'), 'utf8')).toContain('sample.public')
})
