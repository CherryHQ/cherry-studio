import path from 'node:path'

import { Language, Parser } from '@vscode/tree-sitter-wasm'

import { application } from '@application'

export type CommandDialect = 'bash' | 'powershell'

let languages: Record<CommandDialect, Language> | undefined
let initialization: Promise<void> | undefined

/** Grammar tables are immutable; each invocation disposes its own parser and syntax tree. A failed load retries. */
export function initializeCommandParser(): Promise<void> {
  initialization ??= (async () => {
    const assets = application.getPath('feature.agents.command_parser_assets')
    await Parser.init({ locateFile: (filename: string) => path.join(assets, filename) })
    const [bash, powershell] = await Promise.all([
      Language.load(path.join(assets, 'tree-sitter-bash.wasm')),
      Language.load(path.join(assets, 'tree-sitter-powershell.wasm'))
    ])
    languages = { bash, powershell }
  })().catch((error: unknown) => {
    initialization = undefined
    throw error
  })
  return initialization
}

export function createCommandParser(dialect: CommandDialect): Parser {
  if (!languages) throw new Error('Command parser has not been initialized')
  return new Parser().setLanguage(languages[dialect])
}
