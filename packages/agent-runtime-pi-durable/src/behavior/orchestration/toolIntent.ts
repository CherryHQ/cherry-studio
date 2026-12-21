interface IntentTool {
  readonly parameters: unknown
  readonly prepareArguments?: (args: never) => unknown
}

type Schema = Record<string, unknown>

const isRecord = (value: unknown): value is Schema =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

function stripLegacyIntent(args: unknown): unknown {
  if (!isRecord(args) || !('intent' in args)) return args
  const rest = { ...args }
  delete rest.intent
  return rest
}

/** Older conversations can teach a model to repeat Cherry's retired argument. Leave tool-owned fields alone. */
export function createLegacyIntentFilter() {
  const wrapped = new WeakMap<object, object>()
  return <T extends IntentTool>(tool: T): T => {
    const known = wrapped.get(tool)
    if (known) return known as T
    const { parameters } = tool
    if (!isRecord(parameters) || parameters.type !== 'object') return tool
    const properties = parameters.properties ?? {}
    if (!isRecord(properties) || 'intent' in properties) return tool

    const prepare = tool.prepareArguments as ((args: unknown) => unknown) | undefined
    const result = {
      ...tool,
      prepareArguments: prepare ? (args: unknown) => prepare(stripLegacyIntent(args)) : stripLegacyIntent
    }
    wrapped.set(tool, result)
    return result
  }
}
