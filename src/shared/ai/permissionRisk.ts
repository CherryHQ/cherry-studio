export type PermissionRiskEffect = 'destructive' | 'network' | 'irreversible'

// Analyze only the executable command text; the human-readable description
// may mention keywords or URLs the command itself never performs.
function getCommandText(args: unknown): string {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return ''
  const command = (args as Record<string, unknown>).command
  return typeof command === 'string' ? command : ''
}

// Git global options (`-C <repo>`, `-c k=v`, …) precede the subcommand, so strip them to let the
// per-subcommand checks below anchor on `git <sub>`.
const GIT_GLOBAL_OPTIONS = /\bgit\s+(?:(?:-[Cc]\s+\S+|-\S+)\s*)+/g
const SHELL_TOOL_NAMES = new Set(['Bash', 'bash', 'pwsh', 'powershell', 'PowerShell'])
const POWERSHELL_TOOL_NAMES = new Set(['pwsh', 'powershell', 'PowerShell'])

function skipPowerShellQuoted(text: string, start: number): number {
  const quote = text[start]
  let i = start + 1
  if (quote === "'") {
    while (i < text.length) {
      if (text[i] === "'") {
        if (text[i + 1] === "'") {
          i += 2
          continue
        }
        return i + 1
      }
      i++
    }
    return text.length
  }
  while (i < text.length) {
    const ch = text[i]
    if (ch === '`') {
      i += 2
      continue
    }
    if (ch === '"') {
      if (text[i + 1] === '"') {
        i += 2
        continue
      }
      return i + 1
    }
    i++
  }
  return text.length
}

function skipPowerShellHereString(text: string, start: number): number | undefined {
  const quote = text[start + 1]
  if (text[start] !== '@' || (quote !== "'" && quote !== '"')) return undefined
  let i = start + 2
  while (i < text.length && (text[i] === ' ' || text[i] === '\t')) i++
  if (text[i] === '\r' && text[i + 1] === '\n') i += 2
  else if (text[i] === '\n') i += 1
  else return undefined

  while (i < text.length) {
    const lineStart = i
    if (text[lineStart] === quote && text[lineStart + 1] === '@') {
      const after = text[lineStart + 2]
      if (
        after === undefined ||
        after === '\r' ||
        after === '\n' ||
        after === ' ' ||
        after === '\t' ||
        after === ';' ||
        after === '|' ||
        after === '&' ||
        after === ')' ||
        after === '}' ||
        after === '#' ||
        after === '<'
      ) {
        return lineStart + 2
      }
    }
    const nl = text.indexOf('\n', i)
    i = nl === -1 ? text.length : nl + 1
  }
  return text.length
}

function skipPowerShellBlockComment(text: string, start: number): number {
  const close = text.indexOf('#>', start + 2)
  return close === -1 ? text.length : close + 2
}

// Replace comment text with spaces of identical length so command regexes ignore comments
// without shifting match offsets into the original command string.
function maskPowerShellComments(text: string): string {
  let result = ''
  let i = 0
  while (i < text.length) {
    const ch = text[i]
    const hereEnd = ch === '@' ? skipPowerShellHereString(text, i) : undefined
    if (hereEnd !== undefined) {
      result += text.slice(i, hereEnd)
      i = hereEnd
    } else if (ch === "'" || ch === '"') {
      const end = skipPowerShellQuoted(text, i)
      result += text.slice(i, end)
      i = end
    } else if (ch === '`') {
      const end = Math.min(i + 2, text.length)
      result += text.slice(i, end)
      i = end
    } else if (ch === '<' && text[i + 1] === '#') {
      const end = skipPowerShellBlockComment(text, i)
      result += text.slice(i, end).replace(/[^\r\n]/g, ' ')
      i = end
    } else if (ch === '#') {
      const nl = text.indexOf('\n', i)
      const end = nl === -1 ? text.length : nl
      result += ' '.repeat(end - i)
      i = end
    } else {
      result += ch
      i++
    }
  }
  return result
}

function skipPowerShellBalanced(text: string, start: number, open: string, close: string): number {
  let depth = 1
  let i = start + 1
  while (i < text.length && depth > 0) {
    const ch = text[i]
    const hereEnd = ch === '@' ? skipPowerShellHereString(text, i) : undefined
    if (hereEnd !== undefined) {
      i = hereEnd
    } else if (ch === "'" || ch === '"') {
      i = skipPowerShellQuoted(text, i)
    } else if (ch === '<' && text[i + 1] === '#') {
      i = skipPowerShellBlockComment(text, i)
    } else if (ch === '#') {
      const nl = text.indexOf('\n', i)
      i = nl === -1 ? text.length : nl + 1
    } else if (ch === open) {
      depth++
      i++
    } else if (ch === close) {
      depth--
      i++
    } else {
      i++
    }
  }
  return i
}

// Recognize `-WhatIf` / `-WhatIf:$true` only as an unquoted parameter on the current PowerShell command.
function hasActivePowerShellWhatIf(text: string, start: number): boolean {
  let i = start
  let hasWhatIf = false
  while (i < text.length) {
    const ch = text[i]
    if (ch === ' ' || ch === '\t') {
      i++
      continue
    }
    if (ch === '`' && (text[i + 1] === '\n' || (text[i + 1] === '\r' && text[i + 2] === '\n'))) {
      i += text[i + 1] === '\r' ? 3 : 2
      continue
    }
    if (
      ch === '\n' ||
      ch === '\r' ||
      ch === ';' ||
      ch === '|' ||
      ch === '&' ||
      ch === ')' ||
      ch === '}' ||
      ch === '#'
    ) {
      return hasWhatIf
    }
    if (ch === '<' && text[i + 1] === '#') {
      i = skipPowerShellBlockComment(text, i)
      continue
    }
    const topHereEnd = ch === '@' ? skipPowerShellHereString(text, i) : undefined
    if (topHereEnd !== undefined) {
      i = topHereEnd
      continue
    }
    if (ch === "'" || ch === '"') {
      i = skipPowerShellQuoted(text, i)
      continue
    }
    if (ch === '(') {
      i = skipPowerShellBalanced(text, i, '(', ')')
      continue
    }
    if (ch === '{') {
      i = skipPowerShellBalanced(text, i, '{', '}')
      continue
    }
    const tokenStart = i
    let hasQuoteOrGroup = false
    while (i < text.length) {
      const c = text[i]
      if (
        c === ' ' ||
        c === '\t' ||
        c === '\n' ||
        c === '\r' ||
        c === ';' ||
        c === '|' ||
        c === '&' ||
        c === ')' ||
        c === '}'
      ) {
        break
      }
      if (c === '<' && text[i + 1] === '#') break
      const tokenHereEnd = c === '@' ? skipPowerShellHereString(text, i) : undefined
      if (tokenHereEnd !== undefined) {
        hasQuoteOrGroup = true
        i = tokenHereEnd
        continue
      }
      if (c === "'" || c === '"') {
        hasQuoteOrGroup = true
        i = skipPowerShellQuoted(text, i)
        continue
      }
      if (c === '(') {
        hasQuoteOrGroup = true
        i = skipPowerShellBalanced(text, i, '(', ')')
        continue
      }
      if (c === '{') {
        hasQuoteOrGroup = true
        i = skipPowerShellBalanced(text, i, '{', '}')
        continue
      }
      if (c === '`') {
        i += Math.min(2, text.length - i)
        continue
      }
      i++
    }
    if (!hasQuoteOrGroup) {
      const token = text.slice(tokenStart, i)
      if (token === '--' || token === '--%') return hasWhatIf
      if (/^-WhatIf(?::\$true)?$/i.test(token)) {
        hasWhatIf = true
      } else if (/^-WhatIf:/i.test(token)) {
        return false
      }
    }
  }
  return hasWhatIf
}

function hasUnpreviewedPowerShellCommand(text: string, pattern: RegExp): boolean {
  const matcher = new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`)
  for (const match of maskPowerShellComments(text).matchAll(matcher)) {
    const end = match.index + match[0].length
    if (!hasActivePowerShellWhatIf(text, end)) return true
  }
  return false
}

// Mirrors ToolHeader's getCommandActivity patterns; this assigns risk severity,
// that assigns display labels. Check both when covering a new tool.
export function getPermissionRiskEffects(toolName: string, args: unknown): PermissionRiskEffect[] {
  const effects = new Set<PermissionRiskEffect>()
  const text = getCommandText(args)
  const gitText = text.replace(GIT_GLOBAL_OPTIONS, 'git ')
  const lowerText = text.toLowerCase()

  if (toolName === 'Write' || toolName === 'Edit' || toolName === 'MultiEdit' || toolName === 'NotebookEdit') {
    effects.add('destructive')
    effects.add('irreversible')
    return [...effects]
  }

  if (toolName === 'WebFetch' || toolName === 'WebSearch') {
    effects.add('network')
    return [...effects]
  }

  // BashOutput only reads output from an already-running command, so it never carries risk.
  if (!SHELL_TOOL_NAMES.has(toolName)) return []
  const isPowerShellTool = POWERSHELL_TOOL_NAMES.has(toolName)

  // The `(`, backtick, and `/` separators also catch commands inside $(...),
  // backticks, and invocations by absolute path such as /usr/bin/rm.
  // In PowerShell, `rm`/`rmdir`/`del`/`erase`/`rd` alias Remove-Item and honor `-WhatIf` previews.
  const hasDestructiveVerb = isPowerShellTool
    ? /(^|[\s;&|`(/])(dd|truncate|shred|unlink)\s/i.test(text) ||
      hasUnpreviewedPowerShellCommand(text, /(^|[\s;&|`(/])(rm|rmdir|del|erase|rd)(?=\s)/i)
    : /(^|[\s;&|`(/])(rm|rmdir|del|erase|rd|dd|truncate|shred|unlink)\s/i.test(text)
  if (hasDestructiveVerb) {
    effects.add('destructive')
    effects.add('irreversible')
  }
  // `>` truncates the target file. Quotes are separators too, because a redirect adjoined to a
  // quoted argument (`printf "new">f`) writes; `=>`/`>=`, fd duplication and /dev/null do not.
  if (/(^|[\s;&|\w"'`])\d*>{1,2}(?!&[\d-])(?!\s*\/dev\/null\b)(?![=>])\s*\S/.test(text)) {
    effects.add('destructive')
    effects.add('irreversible')
  }
  // `find ... -delete` removes matching files in batch, scoped to one simple
  // command so a later `-delete` past `&&`/`;`/`|` can't leak in.
  if (/\bfind\b[^;&|\n]*\s-delete(\s|$)/.test(text)) {
    effects.add('destructive')
    effects.add('irreversible')
  }
  // Moving a file removes the source path and may overwrite the destination,
  // but it can be moved back, so it is not marked irreversible.
  if (
    isPowerShellTool ? hasUnpreviewedPowerShellCommand(text, /\bmv(?=\s+\S+\s+\S+)/i) : /\bmv\s+\S+\s+\S+/.test(text)
  ) {
    effects.add('destructive')
  }
  // Copying onto an existing destination overwrites it, so flag it like `mv`.
  if (
    isPowerShellTool ? hasUnpreviewedPowerShellCommand(text, /\bcp(?=\s+\S+\s+\S+)/i) : /\bcp\s+\S+\s+\S+/.test(text)
  ) {
    effects.add('destructive')
  }
  // Cover PowerShell cmdlets for both normalized Bash and raw PowerShell/pwsh tool names.
  // `-WhatIf` / `-WhatIf:$true` previews change nothing, scoped to one simple command (newlines included);
  // `-WhatIf:$false` or an unresolved value disables preview, so it must not suppress the warning.
  if (hasUnpreviewedPowerShellCommand(text, /\b(Remove-Item|Clear-Content|Clear-Item)\b/i)) {
    effects.add('destructive')
    effects.add('irreversible')
  }
  if (hasUnpreviewedPowerShellCommand(text, /\bMove-Item\b/i)) {
    effects.add('destructive')
  }
  // Git work-discarders, scoped to one simple command so flags past `&&`/`;`/`|` (or newline)
  // can't leak. `restore`/`checkout --` reset the working tree; `restore --staged` only unstages.
  if (
    /\bgit\s+clean(?![^;&|\n]*--dry-run)(?![^;&|\n]*\s-[a-zA-Z]*n)[^;&|\n]*\s(?:-[a-zA-Z]*f|--force\b)/.test(gitText) ||
    /\bgit\s+reset[^;&|\n]*--hard/.test(gitText) ||
    /\bgit\s+branch[^;&|\n]*-D/.test(gitText) ||
    /\bgit\s+restore\b(?![^;&|\n]*--staged)/i.test(gitText) ||
    /\bgit\s+restore\b[^;&|\n]*--worktree/i.test(gitText) ||
    /\bgit\s+checkout[^;&|\n]*(?:^|\s)--(?:\s|$)/.test(gitText)
  ) {
    effects.add('destructive')
    effects.add('irreversible')
  }
  if (/\b(?:remove|uninstall)\b/.test(lowerText) && /\b(?:npm|pnpm|yarn|bun|pip|uv|cargo|brew)\b/.test(lowerText)) {
    effects.add('destructive')
  }
  if (
    /https?:\/\//i.test(text) ||
    /\b(?:curl|wget|scp|rsync|sftp|ssh(?!-)|nc|ncat|socat|aria2c|telnet|Invoke-WebRequest|Invoke-RestMethod)\b/i.test(
      text
    ) ||
    /\bgit\s+(?:push|fetch|pull|clone)\b/i.test(gitText)
  ) {
    effects.add('network')
  }
  // Dry runs contact the remote but change nothing, so they keep `network` above.
  if (/\bgit\s+push\b(?![^;&|\n]*--dry-run)(?![^;&|\n]*\s-[a-zA-Z]*n)/i.test(gitText)) {
    effects.add('irreversible')
  }

  return [...effects]
}
