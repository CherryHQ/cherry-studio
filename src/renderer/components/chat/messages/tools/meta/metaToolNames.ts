/**
 * Meta-tool names (the deferred-tool dispatch tools). Re-exported from `@shared/ai/tools/cherryToolIdentity`
 * so main and renderer stay aligned without importing React components.
 */
export { isMetaToolName, META_TOOL_NAMES, type MetaToolName } from '@shared/ai/tools/cherryToolIdentity'

/** Pi Code Mode executes tool code; `tool_exec` is its legacy wire name. */
export function isCodemodeToolName(name: string | undefined): boolean {
  if (!name) return false
  const bare = name.startsWith('builtin_') ? name.slice('builtin_'.length) : name
  return bare === 'codemode' || bare === 'tool_exec'
}
