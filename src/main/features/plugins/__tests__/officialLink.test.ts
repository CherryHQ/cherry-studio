import { McpServer, Server } from '@modelcontextprotocol/server'
import { EventsExtension } from '@modelcontextprotocol/server/ext/events'
import { SkillsExtension } from '@modelcontextprotocol/server/ext/skills'
import { TasksExtension } from '@modelcontextprotocol/server/ext/tasks'
import { expect, it } from 'vitest'

import * as sdk from '@cherrystudio/plugin-sdk/server'
import { instantiatePluginModule } from '@shared/utils/officialPluginModule'

import { linkPluginEntry, serverHostModules } from '../package/official/link'

it('uses the host SDK and resolves all bindings before evaluating an entry', () => {
  const from = '@cherrystudio/plugin-sdk/server'
  const host = new Map([[from, sdk]])
  const entry = linkPluginEntry(`import {defineServerPlugin as define} from "${from}";
    const plugin = define({ id: "cherry.test", execution: "trusted-worker" });
    export { plugin, plugin as default };`)
  expect(sdk.isDefinedServerPlugin(instantiatePluginModule(entry, host) as sdk.ServerPluginModule)).toBe(true)
  expect(() => linkPluginEntry(`import {absent} from "${from}"; throw Error("ran"); export default absent`)).toThrow(
    'Missing host export'
  )
  expect(() => instantiatePluginModule(entry, new Map())).toThrow('Missing host export')
})

it('links a packaged server and its extensions to the same SDK instances the transport recognizes', () => {
  const entry = linkPluginEntry(`
    import { Server, McpServer } from '@modelcontextprotocol/server'
    import { EventsExtension } from '@modelcontextprotocol/server/ext/events'
    import { SkillsExtension } from '@modelcontextprotocol/server/ext/skills'
    import { TasksExtension } from '@modelcontextprotocol/server/ext/tasks'
    export default [Server, McpServer, EventsExtension, SkillsExtension, TasksExtension]
  `)
  expect(instantiatePluginModule(entry, new Map(Object.entries(serverHostModules)))).toEqual([
    Server,
    McpServer,
    EventsExtension,
    SkillsExtension,
    TasksExtension
  ])
})

it.each([
  'import { createHmac as hash } from "node:crypto"',
  'import { userInfo } from "node:os"',
  'import { inspect } from "node:util"',
  'import fs from "node:fs"',
  'import { readFileSync } from "node:fs"',
  'import { default as decoder } from "node:string_decoder"'
])('rejects imports missing from the server facade before running plugin code: %s', (statement) => {
  expect(() => linkPluginEntry(statement + '; throw Error("ran"); export default {}')).toThrow('Missing host export')
})

it.each([
  '@modelcontextprotocol/server/stdio',
  '@modelcontextprotocol/server/ext/skills/node',
  'node:net',
  'react',
  '@cherrystudio/plugin-sdk/build',
  '@cherrystudio/plugin-cli/vite'
])('rejects unsupported server imports even when a build skips the Vite adapter: %s', (id) => {
  expect(() => linkPluginEntry(`import * as mod from '${id}'; export default mod`)).toThrow(
    'Unexpected external import: ' + id
  )
})

it.each([
  'import x from "@cherrystudio/plugin-sdk/ui"',
  'import x from "@cherrystudio/plugin-vcs/contract"',
  'import x from "./other.mjs"',
  'export * from "react"',
  'const load = s => import(s)',
  'const url = import.meta.url'
])('rejects unsupported server linkage before execution: %s', (statement) => {
  expect(() => linkPluginEntry(statement + '; export default {}')).toThrow(/Unexpected|Unsupported/)
})

it.each([
  'await Promise.resolve()',
  'for await (const item of []) {}',
  'export default await Promise.resolve({})',
  'if (true) { const value = await (load()) }',
  'export default await (load())',
  'await using resource = acquire()'
])('rejects asynchronous module initialization during linking: %s', (source) => {
  const entry = source.startsWith('export') ? source : source + '; export default {}'
  expect(() => linkPluginEntry(entry)).toThrow('Unsupported top-level await')
})

it('leaves await inside async methods intact without executing the entry during linking', async () => {
  const entry = linkPluginEntry('export default async () => await Promise.resolve(42)')
  const invoke = instantiatePluginModule(entry, new Map()) as () => Promise<number>
  expect(await invoke()).toBe(42)
})

it('hoists a named default function and returns the same binding', () => {
  const entry = linkPluginEntry('plugin.label = "ready"; export default function plugin() {}')
  expect(instantiatePluginModule(entry, new Map())).toHaveProperty('label', 'ready')
})

it('links only the named server primitives used by repository providers', () => {
  const linked = linkPluginEntry(
    `
    import { homedir, tmpdir } from 'node:os'
    import { createHash, randomBytes } from 'node:crypto'
    import { realpathSync } from 'node:fs'
    import { promisify } from 'node:util'
    export default [homedir, tmpdir, createHash, randomBytes, realpathSync, promisify]
  `
  )
  expect(instantiatePluginModule(linked, new Map(Object.entries(serverHostModules)))).toEqual(
    Array(6).fill(expect.any(Function))
  )
})
