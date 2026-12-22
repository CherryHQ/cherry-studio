// Only the standalone GitHub build defines this value. Keep the bundled client's storage identity until migration.
declare const __GITHUB_RELEASE__: { id: string; version: string }
export const pluginIdentity =
  typeof __GITHUB_RELEASE__ === 'undefined' ? ({ id: 'builtin.github' } as const) : __GITHUB_RELEASE__
