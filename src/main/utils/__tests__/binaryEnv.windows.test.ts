import type * as NodePath from 'path'
import path from 'path'

import { beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'

// Pin the Windows code path so we exercise mergeBinaryExecutionEnv's
// case-insensitive PATH dedup (the `.toLowerCase()` branch), which the
// host-platform run in binaryEnv.test.ts (isWin=false) cannot reach.
vi.mock('@main/core/platform', () => ({
  isWin: true,
  isMac: false,
  isLinux: false,
  isDev: false,
  isPortable: false
}))

vi.mock('@application', () => ({
  application: {
    getPath: (key: string) => {
      if (key === 'feature.binary.data') return 'C:\\data\\binary-manager'
      if (key === 'feature.binary.data.isolated.localappdata') return 'C:\\data\\binary-manager\\localappdata'
      if (key === 'feature.binary.data.isolated.appdata') return 'C:\\data\\binary-manager\\appdata'
      if (key === 'cherry.bin') return 'C:\\data\\bin'
      return `/mock/${key}`
    }
  }
}))

vi.mock('path')

import {
  getBinaryIsolatedHomeEnv,
  isWindowsAppsPathSegment,
  mergeBinaryExecutionEnv,
  mergePathSuffixes,
  mergeTieredPath
} from '../binaryEnv'

describe('mergeBinaryExecutionEnv (Windows)', () => {
  beforeEach(async () => {
    // Route join/normalize to the REAL win32 implementations so the dedup's
    // canonicalization is exercised against actual Windows path semantics
    // (backslash/forward-slash folding, `..` collapse) on a posix CI host —
    // an identity stub would let separator variants slip through untested.
    // vi.importActual bypasses the module-level `vi.mock('path')` (which would
    // otherwise auto-mock win32 too, returning undefined).
    vi.clearAllMocks()
    const { win32 } = await vi.importActual<typeof NodePath>('path')
    vi.mocked(path.join).mockImplementation((...args) => win32.join(...args))
    vi.mocked(path.normalize).mockImplementation((p) => win32.normalize(p))
  })

  it('dedups PATH segments case-insensitively and keeps the prepended shims dir first', () => {
    // Windows paths are case-insensitive, so a differently-cased duplicate of the
    // shims dir (and of any system dir) must collapse to one — first occurrence wins.
    const shims = 'C:\\data\\binary-manager\\shims'
    const { Path } = mergeBinaryExecutionEnv({
      Path: 'c:\\data\\binary-manager\\SHIMS;C:\\Windows;c:\\windows'
    })

    const segments = Path.split(';')
    expect(segments[0]).toBe(shims) // prepended copy wins, later cased duplicate dropped
    expect(segments.filter((s) => s.toLowerCase() === shims.toLowerCase())).toHaveLength(1)
    expect(segments.filter((s) => s.toLowerCase() === 'c:\\windows')).toHaveLength(1)
  })

  it('collapses duplicate PATH casings into one key, merging segments from all of them', () => {
    // Windows env keys are case-insensitive: an input carrying both `Path` and
    // `PATH` must collapse to a single key so a stale casing cannot shadow the
    // merged value at spawn time — and no segment from either casing is lost.
    const shims = 'C:\\data\\binary-manager\\shims'
    const merged = mergeBinaryExecutionEnv({ Path: 'C:\\Windows', PATH: 'C:\\Other' })

    const pathKeys = Object.keys(merged).filter((k) => k.toLowerCase() === 'path')
    expect(pathKeys).toHaveLength(1) // collapsed to a single canonical key

    const segments = merged[pathKeys[0]].split(';')
    expect(segments[0]).toBe(shims) // shims still first
    expect(segments).toContain('C:\\Windows') // kept from the `Path` casing
    expect(segments).toContain('C:\\Other') // kept from the `PATH` casing
  })

  it('folds forward-slash and backslash spellings of the same dir via real normalize', () => {
    // win32.normalize turns `C:/Windows` into `C:\Windows`, so the two spellings
    // canonicalize to one entry — a case the old identity-normalize stub missed.
    // Dedup keeps the first original spelling, so `C:/Windows` survives.
    const shims = 'C:\\data\\binary-manager\\shims'
    const { Path } = mergeBinaryExecutionEnv({
      Path: 'C:/Windows;C:\\Windows'
    })

    expect(Path.split(';')).toEqual([shims, 'C:/Windows'])
  })

  it('appends and deduplicates a fallback after all caller PATH casings', () => {
    const merged = mergePathSuffixes({ Path: 'C:\\User\\Bin', PATH: 'C:\\Windows;C:\\DATA\\BIN' }, ['C:\\data\\bin'])

    const pathKeys = Object.keys(merged).filter((key) => key.toLowerCase() === 'path')
    expect(pathKeys).toHaveLength(1)
    expect(merged[pathKeys[0]].split(';')).toEqual(['C:\\User\\Bin', 'C:\\Windows', 'C:\\DATA\\BIN'])
  })

  it('folds trailing-separator spellings of the same directory', () => {
    // win32.normalize keeps a trailing separator, so `C:\Tools\` and `C:\Tools`
    // canonicalize differently although they name one directory. The first
    // spelling wins verbatim (same contract as the slash-folding case above).
    const shims = 'C:\\data\\binary-manager\\shims'
    const { Path } = mergeBinaryExecutionEnv({
      Path: 'C:\\Tools;C:\\Tools\\;c:\\tools;C:\\DATA\\BIN\\'
    })

    expect(Path.split(';')).toEqual([shims, 'C:\\Tools', 'C:\\DATA\\BIN\\'])
  })

  it('keeps a bare drive root distinct from a drive-relative entry', () => {
    // Stripping the trailing separator must not turn the drive root `C:\` into
    // the drive-relative `C:` — they are different directories.
    const merged = mergePathSuffixes({ Path: 'C:\\Tools' }, ['C:\\', 'C:'])

    const pathKeys = Object.keys(merged).filter((key) => key.toLowerCase() === 'path')
    expect(merged[pathKeys[0]].split(';')).toEqual(['C:\\Tools', 'C:\\', 'C:'])
  })

  it('excludes Windows PATH entries even when they carry a trailing backslash or quotes', () => {
    const merged = mergePathSuffixes(
      { Path: 'C:\\Alias\\;"C:\\Legacy\\Shims";C:\\dev\\node' },
      [],
      ['c:\\alias', 'C:\\Legacy\\Shims']
    )

    expect(merged.Path).toBe('C:\\dev\\node')
  })

  it('relocates LOCALAPPDATA/APPDATA into the isolated data dir on Windows', () => {
    // aqua/Sigstore/TUF resolves its cache/config from %LOCALAPPDATA%/%APPDATA%;
    // the install subprocess strips the user's real values, so the isolated home
    // must supply them or verification fails with "Could not determine cache
    // directory" (#16719). Only set on Windows.
    const env = getBinaryIsolatedHomeEnv()
    expect(env['LOCALAPPDATA']).toBe('C:\\data\\binary-manager\\localappdata')
    expect(env['APPDATA']).toBe('C:\\data\\binary-manager\\appdata')
  })

  it('orders override -> user before WindowsApps -> beforeWindowsApps -> WindowsApps+ -> fallback', () => {
    const merged = mergeTieredPath(
      {
        Path: 'C:\\User\\pwsh;C:\\Windows\\System32;"C:\\Users\\Alice\\AppData\\Local\\Microsoft\\WindowsApps\\";C:\\Managed\\pwsh;C:\\After\\Tools',
        PATH: 'c:\\windows\\system32;C:\\Extra\\Bin'
      },
      {
        override: ['C:\\Cherry\\shims'],
        beforeWindowsApps: ['c:\\managed\\pwsh'],
        fallback: ['C:\\Cherry\\bin', 'C:\\Cherry\\git\\cmd'],
        exclude: ['C:\\Extra\\Bin']
      }
    )

    expect(Object.keys(merged).filter((k) => k.toLowerCase() === 'path')).toEqual(['Path'])
    expect(merged.Path.split(';')).toEqual([
      'C:\\Cherry\\shims',
      'C:\\User\\pwsh',
      'C:\\Windows\\System32',
      'c:\\managed\\pwsh',
      '"C:\\Users\\Alice\\AppData\\Local\\Microsoft\\WindowsApps\\"',
      'C:\\After\\Tools',
      'C:\\Cherry\\bin',
      'C:\\Cherry\\git\\cmd'
    ])
  })

  it('keeps beforeWindowsApps ahead of fallback when WindowsApps is absent from PATH', () => {
    const merged = mergeTieredPath(
      { Path: 'C:\\Windows\\System32;C:\\User\\Tools' },
      {
        override: ['C:\\Cherry\\shims'],
        beforeWindowsApps: ['C:\\Cherry\\powershell\\7.5.13\\x64'],
        fallback: ['C:\\Cherry\\bin']
      }
    )

    expect(merged.Path.split(';')).toEqual([
      'C:\\Cherry\\shims',
      'C:\\Windows\\System32',
      'C:\\User\\Tools',
      'C:\\Cherry\\powershell\\7.5.13\\x64',
      'C:\\Cherry\\bin'
    ])
  })

  it('detects Microsoft\\WindowsApps segments across casing, quotes, and slash variants without matching custom WindowsApps dirs', () => {
    expect(isWindowsAppsPathSegment('"C:/Users/Alice/AppData/Local/Microsoft/WindowsApps/"')).toBe(true)
    expect(isWindowsAppsPathSegment('C:\\Users\\Alice\\AppData\\Local\\Microsoft\\WindowsApps\\PowerShell')).toBe(true)
    expect(isWindowsAppsPathSegment('C:\\Tools\\WindowsApps')).toBe(false)
    expect(isWindowsAppsPathSegment('C:\\Tools\\WindowsApps\\PowerShell')).toBe(false)
    expect(isWindowsAppsPathSegment('C:\\WINDOWS\\System32')).toBe(false)
    expect(isWindowsAppsPathSegment('')).toBe(false)

    const customMerged = mergeTieredPath(
      { Path: 'C:\\Tools\\WindowsApps;C:\\Users\\Alice\\AppData\\Local\\Microsoft\\WindowsApps' },
      { beforeWindowsApps: ['C:\\Cherry\\powershell\\7.5.13\\x64'] }
    )
    expect(customMerged.Path.split(';')).toEqual([
      'C:\\Tools\\WindowsApps',
      'C:\\Cherry\\powershell\\7.5.13\\x64',
      'C:\\Users\\Alice\\AppData\\Local\\Microsoft\\WindowsApps'
    ])
  })

  it('does not override the uv cache for a spaced Windows profile', () => {
    const getPath = application.getPath
    const spy = vi.spyOn(application, 'getPath').mockImplementation((key, filename) => {
      if (key === 'feature.binary.data') return 'C:\\Dev Oslo\\Toolchain\\mise'
      if (key === 'feature.binary.data.isolated.localappdata') return 'C:\\Dev Oslo\\Toolchain\\mise\\localappdata'
      if (key === 'feature.binary.data.isolated.appdata') return 'C:\\Dev Oslo\\Toolchain\\mise\\appdata'
      return getPath(key, filename)
    })
    try {
      expect(getBinaryIsolatedHomeEnv()).toEqual({
        HOME: 'C:\\Dev Oslo\\Toolchain\\mise\\home',
        XDG_CONFIG_HOME: 'C:\\Dev Oslo\\Toolchain\\mise\\xdg\\config',
        XDG_CACHE_HOME: 'C:\\Dev Oslo\\Toolchain\\mise\\xdg\\cache',
        XDG_STATE_HOME: 'C:\\Dev Oslo\\Toolchain\\mise\\xdg\\state',
        LOCALAPPDATA: 'C:\\Dev Oslo\\Toolchain\\mise\\localappdata',
        APPDATA: 'C:\\Dev Oslo\\Toolchain\\mise\\appdata'
      })
      expect(getBinaryIsolatedHomeEnv()).not.toHaveProperty('UV_CACHE_DIR')
    } finally {
      spy.mockRestore()
    }
  })
})
