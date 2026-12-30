const shared = ['@cherrystudio/plugin-sdk', '@cherrystudio/plugin-sdk/api'] as const
const hostImports = {
  server: [
    ...shared,
    '@cherrystudio/plugin-sdk/gen-ui',
    '@cherrystudio/plugin-sdk/gen-ui/jsx-runtime',
    '@cherrystudio/plugin-sdk/gen-ui/jsx-dev-runtime',
    '@cherrystudio/plugin-sdk/server',
    '@cherrystudio/plugin-sdk/server/agent',
    '@modelcontextprotocol/server',
    '@modelcontextprotocol/server/ext/events',
    '@modelcontextprotocol/server/ext/skills',
    '@modelcontextprotocol/server/ext/tasks',
    'node:child_process',
    'node:crypto',
    'node:fs',
    'node:fs/promises',
    'node:os',
    'node:path',
    'node:string_decoder',
    'node:url',
    'node:util'
  ],
  ui: [
    ...shared,
    '@cherrystudio/plugin-sdk/ui',
    '@cherrystudio/plugin-sdk/ui/agent',
    '@cherrystudio/ui',
    'react',
    'react-dom',
    'react/jsx-runtime'
  ]
} as const

export type PluginSide = keyof typeof hostImports
export type HostModules<Side extends PluginSide> = Record<(typeof hostImports)[Side][number], object>

/** Build tools and the artifact linker check the same host module names without loading their implementations. */
export function allowedImports(side: PluginSide): ReadonlySet<string> {
  return new Set(hostImports[side])
}

/** The builder and archive reader must agree on every executable entry. */
export const namespace = 'com.cherryai.studio'
export const officialPagePath = `${namespace}/apps/index.html`
export const nativeEntries = {
  server: `./${namespace}/server/index.mjs`,
  ui: `./${namespace}/ui/index.mjs`
} as const
export const workerEntry = <T extends string>(slot: T) => `./${namespace}/workers/${slot}.mjs` as const
