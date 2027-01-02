import path from 'node:path'

import type { defineTool } from '@earendil-works/pi-durable'
import * as z from 'zod'

import { confinedSearch, expandHome } from '@main/ai/mcp/servers/filesystem'
import { normalizePiNativePathInput } from '@main/ai/toolApproval/userDataSqliteGuard'

const SKIPPED = 'Skips .git, node_modules, dist, build and __pycache__.'
const searchPath = (kind: string) =>
  z.string().optional().describe(`${kind} (relative or absolute). Defaults to the working directory`)

const schemas = {
  grep: z.object({
    pattern: z.string().min(1).describe('Regular expression to search for, case-insensitive'),
    path: searchPath('Directory or file to search'),
    glob: z.string().optional().describe('Only search files matching this glob, e.g. "*.ts" or "*.{ts,tsx}"')
  }),
  find: z.object({
    pattern: z.string().min(1).describe('Glob to match files against, e.g. "*.json" or "src/**/*.ts"'),
    path: searchPath('Directory to search')
  }),
  ls: z.object({
    path: searchPath('Directory to list'),
    recursive: z.boolean().optional().describe('Also list subdirectories, up to 5 levels deep')
  })
}

export const DURABLE_SEARCH_TOOL_NAMES = Object.keys(schemas) as readonly (keyof typeof schemas)[]

/**
 * Read-only workspace search for Pi Durable, which ships none. Each call is confined to the path the approval gate
 * judged.
 */
export function createDurableSearchTools(define: typeof defineTool, cwd: string) {
  // Resolve like the gate and native `read`, so the approved path is the searched one.
  const resolveTarget = (value: string | undefined) =>
    path.resolve(cwd, expandHome(normalizePiNativePathInput(value || '.')))

  const search = <Schema extends z.ZodType>(
    name: keyof typeof schemas,
    description: string,
    schema: Schema,
    run: (args: z.infer<Schema>, signal: AbortSignal | undefined) => Promise<string>
  ) =>
    define({
      name,
      description,
      parameters: z.toJSONSchema(schema, { io: 'input' }),
      replay: 'safe',
      async execute(args, _api, context) {
        const signal = context.abortSignal
        signal?.throwIfAborted()
        try {
          return { output: [{ type: 'text', text: await run(schema.parse(args), signal) }] }
        } finally {
          // A killed search looks like a failed or finished one; report the stop instead.
          signal?.throwIfAborted()
        }
      }
    })

  return [
    search(
      'grep',
      `Search file contents by regular expression. Returns matching lines with file paths and line numbers, max 100. Respects .gitignore and skips hidden files. ${SKIPPED} Prefer this over shell commands for searching.`,
      schemas.grep,
      ({ pattern, path: value, glob }, signal) =>
        confinedSearch.grep(resolveTarget(value), { pattern, include: glob }, signal)
    ),
    search(
      'find',
      `Find files by glob pattern. Returns absolute paths, most recently modified first, max 100. Respects .gitignore and skips hidden files. ${SKIPPED} Prefer this over shell commands for finding files.`,
      schemas.find,
      ({ pattern, path: value }, signal) => confinedSearch.glob(resolveTarget(value), { pattern }, signal)
    ),
    search(
      'ls',
      `List a directory, directories first, max 100 entries. Hidden files are not shown. ${SKIPPED}`,
      schemas.ls,
      ({ path: value, recursive }) => confinedSearch.ls(resolveTarget(value), { recursive })
    )
  ]
}
