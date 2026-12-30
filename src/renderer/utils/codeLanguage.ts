import type { TerminalResourceState } from '@shared/types/terminal'
import { codeLanguages } from '@shared/utils/codeLanguages'

const POSIX_SHELL_LANGUAGES = new Set(['bash', 'sh', 'shell', 'zsh'])
const POWERSHELL_LANGUAGES = new Set(['powershell', 'pwsh'])
const WINDOWS_BATCH_LANGUAGES = new Set(['cmd', 'bat'])
const TERMINAL_RUNNABLE_LANGUAGES = new Set([
  ...POSIX_SHELL_LANGUAGES,
  ...POWERSHELL_LANGUAGES,
  ...WINDOWS_BATCH_LANGUAGES
])

export type TerminalCreateShell = 'default' | 'posix' | 'bash' | 'powershell'

export function isTerminalRunnableLanguage(language: string): boolean {
  return TERMINAL_RUNNABLE_LANGUAGES.has(language.trim().toLowerCase())
}

export function resolveTerminalShellForLanguage(language: string): {
  createShell: TerminalCreateShell
  compatibleShells: readonly TerminalResourceState['shell'][]
} {
  const normalized = language.trim().toLowerCase()
  if (POWERSHELL_LANGUAGES.has(normalized)) {
    return { createShell: 'powershell', compatibleShells: ['powershell'] }
  }
  if (POSIX_SHELL_LANGUAGES.has(normalized)) {
    return { createShell: 'posix', compatibleShells: ['bash', 'zsh'] }
  }
  if (WINDOWS_BATCH_LANGUAGES.has(normalized)) {
    return { createShell: 'default', compatibleShells: ['powershell', 'bash', 'zsh'] }
  }
  return { createShell: 'default', compatibleShells: ['bash', 'zsh', 'powershell'] }
}

// Cache for extension to language mapping (built lazily)
let extensionToLanguageCache: Map<string, string> | null = null

// The linguist-generated `codeLanguages` table lists every language that
// claims an extension. Cache-build resolves collisions by first-match-wins in
// Object.entries order (alphabetical-ish), which picks the wrong owner for
// common extensions — e.g. `.md` → 'GCC Machine Description', `.html` →
// 'Ecmarkup', `.sql` → 'PLpgSQL'. Pin the conventional primary language for
// the extensions where the alphabetical winner is clearly wrong.
const PRIMARY_EXTENSION_OVERRIDES: Record<string, string> = {
  md: 'Markdown',
  yml: 'YAML',
  yaml: 'YAML',
  html: 'HTML',
  sql: 'SQL',
  rs: 'Rust',
  txt: 'Text',
  php: 'PHP'
}

/**
 * Build a cache mapping extensions to language names
 */
function buildExtensionCache(): Map<string, string> {
  if (extensionToLanguageCache) {
    return extensionToLanguageCache
  }

  extensionToLanguageCache = new Map()
  for (const [langName, data] of Object.entries(codeLanguages)) {
    if (data.extensions) {
      for (const ext of data.extensions) {
        // Store without the leading dot, lowercase
        const normalizedExt = ext.startsWith('.') ? ext.slice(1).toLowerCase() : ext.toLowerCase()
        // Only set if not already mapped (first language wins)
        if (!extensionToLanguageCache.has(normalizedExt)) {
          extensionToLanguageCache.set(normalizedExt, langName)
        }
      }
    }
  }
  return extensionToLanguageCache
}

/**
 * 根据文件扩展名获取语言名称
 * @param extension 文件扩展名（带或不带点）
 * @returns 语言名称，如果未找到则返回扩展名本身
 */
export function getLanguageByExtension(extension: string): string {
  if (!extension) return 'text'

  // Normalize extension: remove leading dot and lowercase
  const normalizedExt = extension.startsWith('.') ? extension.slice(1).toLowerCase() : extension.toLowerCase()

  if (Object.hasOwn(PRIMARY_EXTENSION_OVERRIDES, normalizedExt)) return PRIMARY_EXTENSION_OVERRIDES[normalizedExt]

  const cache = buildExtensionCache()
  return cache.get(normalizedExt) || normalizedExt
}

/**
 * 根据文件路径获取语言名称
 * @param filePath 文件路径
 * @returns 语言名称
 */
export function getLanguageByFilePath(filePath: string): string {
  if (!filePath) return 'text'

  // Take the basename before looking for the extension. Splitting on `.` alone reads the last
  // dot of the whole path, so a dot inside a directory name or a dotless file name feeds a path
  // fragment to the lookup: `/home/john.doe/notes` yielded `doe/notes` and `/srv/Makefile`
  // yielded `/srv/makefile`, both of which became the language label shown in the file preview
  // and in the agent's read/write tools (and match no highlighter).
  const basename = filePath.split(/[\\/]/).pop() ?? ''
  const dot = basename.lastIndexOf('.')
  if (dot < 0) return 'text'

  return getLanguageByExtension(basename.slice(dot + 1))
}

/**
 * 根据语言名称获取文件扩展名
 * - 先精确匹配，再忽略大小写，最后匹配别名
 * - 返回第一个扩展名
 * @param language 语言名称
 * @returns 文件扩展名
 */
export function getExtensionByLanguage(language: string): string {
  const lowerLanguage = language.toLowerCase()

  // 精确匹配语言名称
  const directMatch = codeLanguages[language]
  if (directMatch?.extensions?.[0]) {
    return directMatch.extensions[0]
  }

  // 大小写不敏感的语言名称匹配
  for (const [langName, data] of Object.entries(codeLanguages)) {
    if (langName.toLowerCase() === lowerLanguage && data.extensions?.[0]) {
      return data.extensions[0]
    }
  }

  // 通过别名匹配
  for (const [, data] of Object.entries(codeLanguages)) {
    if (data.aliases?.some((alias) => alias.toLowerCase() === lowerLanguage)) {
      return data.extensions?.[0] || `.${language}`
    }
  }

  // 回退到语言名称
  return `.${language}`
}
