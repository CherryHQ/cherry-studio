import path from 'node:path'

const WPS_LAUNCHER_EXE = 'ksolaunch.exe'
const WPS_EXACT_ALIASES = ['wps.exe', 'et.exe']

export function resolveWindowsBlacklist(rawList: readonly string[]) {
  const normalized = new Set<string>()

  for (const rawEntry of rawList) {
    const trimmed = rawEntry.trim()
    const quotedPath = /^"([^"]*)"/.exec(trimmed)
    const candidate = quotedPath ? quotedPath[1].trim() : trimmed
    if (!candidate || candidate.endsWith('\\') || candidate.endsWith('/') || /^[a-zA-Z]:$/.test(candidate)) {
      continue
    }

    const entry = path.win32.parse(candidate).base.trim().toLowerCase()
    if (entry) normalized.add(entry)
  }

  const entries = [...normalized]
  if (!normalized.has(WPS_LAUNCHER_EXE)) {
    return { entries, nativeEntries: entries, exactAliases: [] }
  }

  return {
    entries,
    // Native matching uses substrings, so keep the short et.exe alias on the JS side.
    nativeEntries: [...new Set([...entries, 'wps.exe'])],
    exactAliases: [...WPS_EXACT_ALIASES]
  }
}
