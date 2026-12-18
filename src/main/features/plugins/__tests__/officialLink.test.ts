import { expect, it } from 'vitest'

import * as sdk from '@cherrystudio/plugin-sdk/server'
import { instantiatePluginModule } from '@shared/utils/officialPluginModule'

import { allowedImports, linkPluginEntry } from '../package/official/link'

it('uses the host SDK and resolves all bindings before evaluating an entry', () => {
  const from = '@cherrystudio/plugin-sdk/server'
  const host = new Map([[from, sdk]])
  const link = (text: string) => linkPluginEntry(text, allowedImports('server', false))
  const entry = link(`import {defineServerPlugin as define} from "${from}";
    const plugin = define({ id: "cherry.test", execution: "trusted-worker" });
    export { plugin, plugin as default };`)
  expect(sdk.isDefinedServerPlugin(instantiatePluginModule(entry, host) as sdk.ServerPluginModule)).toBe(true)
  const missing = link(`import {absent} from "${from}"; throw Error("ran"); export default absent`)
  expect(() => instantiatePluginModule(missing, host)).toThrow('Missing host export')
})

it.each([
  'import x from "node:path"',
  'import x from "@cherrystudio/plugin-sdk/server"',
  'import x from "@cherrystudio/plugin-vcs/contract"',
  'import x from "./other.mjs"',
  'export * from "react"',
  'const load = s => import(s)',
  'const url = import.meta.url'
])('rejects unsupported UI linkage before execution: %s', (statement) => {
  expect(() => linkPluginEntry(statement + '; export default {}', allowedImports('ui', false))).toThrow(
    /Unexpected|Unsupported/
  )
})
