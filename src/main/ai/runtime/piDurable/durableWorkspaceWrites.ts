import { lstat, stat } from 'node:fs/promises'

import type { Context } from '@earendil-works/chord/context'
import type { ToolExecutionApi, ToolRegistration } from '@earendil-works/pi-durable'
import type { ExecutionEnv } from '@earendil-works/pi-durable/env'

import { normalizePiNativePathInput } from '@main/ai/utils/piNativePath'
import { canonicalizePathForContainment } from '@main/utils/file'

const FILE_TOOLS = new Set(['read', 'edit', 'write'])
const DELIVERY_UNAVAILABLE = 'This delivery is unavailable to the current tool call.'

type Scope = { writeTarget?: string; isCurrent(): boolean }
type ScopeReader = (name: string, api: ToolExecutionApi, context: Context) => Promise<Scope | undefined>

function withEnvironment(base: ExecutionEnv, overrides: Partial<ExecutionEnv>): ExecutionEnv {
  return new Proxy(base, {
    get(target, key) {
      if (Object.hasOwn(overrides, key)) return Reflect.get(overrides, key)
      const original = Reflect.get(target, key, target)
      return typeof original === 'function' ? original.bind(target) : original
    }
  })
}

export function isWorkspaceFileTool(name: string): boolean {
  return FILE_TOOLS.has(name)
}

export async function resolveWorkspaceWriteTarget(path: unknown, env: ExecutionEnv, context: Context) {
  if (typeof path !== 'string') throw new Error(DELIVERY_UNAVAILABLE)
  const absolute = await env.absolutePath(normalizePiNativePathInput(path), context)
  const physical = absolute.ok && (await canonicalizePathForContainment(absolute.value, { allowMissing: true }))
  if (!physical) throw new Error(DELIVERY_UNAVAILABLE)
  return physical
}

export function guardWorkspaceFileTools(
  readScope: ScopeReader,
  assertWritePath: (requested: string, physical: string) => Promise<void>
): (tool: ToolRegistration) => ToolRegistration {
  let workspace: { dev: bigint; ino: bigint } | undefined

  async function assertWorkspace(cwd: string) {
    // Pi creates missing parent directories. A lost workspace must not be recreated by a queued write.
    const current = await stat(cwd, { bigint: true })
    workspace ??= current
    if (!current.isDirectory() || current.dev !== workspace.dev || current.ino !== workspace.ino)
      throw new Error(DELIVERY_UNAVAILABLE)
  }

  return (tool) => {
    if (!isWorkspaceFileTool(tool.name)) return tool
    return {
      ...tool,
      async execute(args, api, context) {
        const scope = await readScope(tool.name, api, context)
        if (!scope) return tool.execute(args, api, context)
        const env = api.env
        if (!env) throw new Error(DELIVERY_UNAVAILABLE)
        const assertScope = () => {
          context.abortSignal?.throwIfAborted()
          if (!scope.isCurrent()) throw new Error(DELIVERY_UNAVAILABLE)
        }

        await assertWorkspace(env.cwd)
        assertScope()
        if (tool.name === 'read') {
          const result = await tool.execute(args, api, context)
          assertScope()
          return result
        }

        // A directory alias can change while approval is pending or Pi's mutation queue is busy.
        const physical = scope.writeTarget
        if (!physical) throw new Error(DELIVERY_UNAVAILABLE)
        const currentTarget = async (requested: string) => {
          if ((await canonicalizePathForContainment(requested, { allowMissing: true })) !== physical)
            throw new Error('The file target changed. Retry the tool call.')
          return physical
        }
        const guarded = withEnvironment(env, {
          async readTextFile(requested, childContext) {
            const target = await currentTarget(requested)
            assertScope()
            return env.readTextFile(target, childContext)
          },
          async writeFile(requested, content, childContext) {
            await assertWritePath(requested, physical)
            await assertWorkspace(env.cwd)
            await currentTarget(requested)
            // Pi writes in place, and a hard link can alias a managed file outside its storage root.
            const target = await lstat(physical).catch((error: NodeJS.ErrnoException) => {
              if (error.code !== 'ENOENT') throw error
            })
            if (target && (!target.isFile() || target.nlink !== 1)) throw new Error(DELIVERY_UNAVAILABLE)
            assertScope()
            return env.writeFile(physical, content, childContext)
          }
        })
        return tool.execute(args, { ...api, env: guarded }, context)
      }
    }
  }
}
