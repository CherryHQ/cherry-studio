import path from 'path'

export function splitGlobPatterns(include: string): string[] {
  const patterns: string[] = []
  let start = 0
  let braceDepth = 0
  let inCharClass = false
  let charClassStart = -1

  for (let i = 0; i < include.length; i++) {
    const ch = include[i]
    if (ch === '\\') {
      i++
      continue
    }
    if (inCharClass) {
      // A leading `]` (optionally after `!` or `^`) is a literal character, not the class closer.
      if (
        ch === ']' &&
        i > charClassStart + 1 &&
        !(i === charClassStart + 2 && (include[charClassStart + 1] === '!' || include[charClassStart + 1] === '^'))
      ) {
        inCharClass = false
      }
      continue
    }
    if (ch === '[') {
      inCharClass = true
      charClassStart = i
    } else if (ch === '{') {
      braceDepth++
    } else if (ch === '}' && braceDepth > 0) {
      braceDepth--
    } else if (ch === ',' && braceDepth === 0) {
      const pattern = include.slice(start, i).trim()
      if (pattern) patterns.push(pattern)
      start = i + 1
    }
  }

  const tail = include.slice(start).trim()
  if (tail) patterns.push(tail)
  return patterns
}

function validateGlobPattern(pattern: string): void {
  let inCharClass = false
  let charClassStart = -1
  let braceDepth = 0

  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]
    if (ch === '\\') {
      i++
      continue
    }
    if (inCharClass) {
      if (
        ch === ']' &&
        i > charClassStart + 1 &&
        !(i === charClassStart + 2 && (pattern[charClassStart + 1] === '!' || pattern[charClassStart + 1] === '^'))
      ) {
        inCharClass = false
      }
      continue
    }
    if (ch === '[') {
      inCharClass = true
      charClassStart = i
    } else if (ch === '{') {
      if (braceDepth > 0) {
        throw new Error(`Invalid glob pattern "${pattern}": nested alternate groups are not allowed`)
      }
      braceDepth++
    } else if (ch === '}' && braceDepth > 0) {
      braceDepth--
    }
  }

  if (inCharClass) {
    throw new Error(`Invalid glob pattern "${pattern}": unclosed character class; missing ']'`)
  }
  if (braceDepth > 0) {
    throw new Error(`Invalid glob pattern "${pattern}": unclosed alternate group; missing '}'`)
  }
}

function matchesGlob(relativePath: string, pattern: string): boolean {
  const normalizedPath = relativePath.replace(/\\/g, '/')
  let normalizedPattern = pattern
  while (normalizedPattern.startsWith('./')) normalizedPattern = normalizedPattern.slice(2)
  if (!normalizedPattern.includes('/')) {
    const basename = normalizedPath.slice(normalizedPath.lastIndexOf('/') + 1)
    return path.posix.matchesGlob(basename, normalizedPattern)
  }
  return path.posix.matchesGlob(normalizedPath, normalizedPattern)
}

export function createGlobMatcher(patterns: string[]): (relativePath: string) => boolean {
  const rules = patterns.map((raw) => {
    const negated = raw.startsWith('!')
    const pattern = negated ? raw.slice(1) : raw
    if (!pattern) throw new Error('Invalid glob pattern: pattern cannot be empty')
    validateGlobPattern(pattern)
    return { negated, pattern }
  })
  const whitelist = rules.some((rule) => !rule.negated)

  return (relativePath) => {
    let included = !whitelist
    for (const rule of rules) {
      if (matchesGlob(relativePath, rule.pattern)) included = !rule.negated
    }
    return included
  }
}
