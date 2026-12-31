import type * as PiCodemode from '@earendil-works/pi-codemode'
import type * as PiCodemodeDeclarations from '@earendil-works/pi-codemode/declarations'
import type * as PiCodemodeDiscovery from '@earendil-works/pi-codemode/discovery'
import type * as PiCodemodeSource from '@earendil-works/pi-codemode/source'

export interface PiCodemodeModules {
  readonly codemode: typeof PiCodemode
  readonly declarations: typeof PiCodemodeDeclarations
  readonly discovery: typeof PiCodemodeDiscovery
  readonly source: typeof PiCodemodeSource
}

let cachedModules: Promise<PiCodemodeModules> | undefined

/**
 * Load `@earendil-works/pi-codemode` dynamically via ESM `import()`.
 * The package is ESM-only (`"exports"` exposes only `"import"`, not `"require"`) and kept external
 * in Cherry Studio's CommonJS Electron main bundle, so static imports would emit `require()` and fail at boot.
 */
export function loadPiCodemode(): Promise<PiCodemodeModules> {
  cachedModules ??= Promise.all([
    import('@earendil-works/pi-codemode'),
    import('@earendil-works/pi-codemode/declarations'),
    import('@earendil-works/pi-codemode/discovery'),
    import('@earendil-works/pi-codemode/source')
  ]).then(([codemode, declarations, discovery, source]) => ({
    codemode,
    declarations,
    discovery,
    source
  }))
  return cachedModules
}
