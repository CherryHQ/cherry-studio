import * as z from 'zod'

export const linkedPluginModuleSchema = z.strictObject({
  bindings: z.array(z.strictObject({ from: z.string(), local: z.string(), name: z.string().nullable() })),
  body: z.string()
})

export type LinkedPluginModule = z.infer<typeof linkedPluginModuleSchema>

/** Only for authenticated, consented native code. This shares host identities, it is not a sandbox. */
export function instantiatePluginModule(entry: LinkedPluginModule, modules: ReadonlyMap<string, object>): unknown {
  const values = entry.bindings.map(({ from, name }) => {
    const host = modules.get(from)
    if (!host || (name !== null && !Object.hasOwn(host, name))) throw new Error(`Missing host export: ${from}/${name}`)
    return name === null ? host : Reflect.get(host, name)
  })
  const factory = new Function(...entry.bindings.map(({ local }) => local), '"use strict";\n' + entry.body)
  return factory(...values)
}
