import type { BigIntStats } from 'node:fs'
import { access, constants, lstat, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'

import type { Context } from '@earendil-works/chord/context'
import type { ToolExecutionApi, ToolRegistration } from '@earendil-works/pi-durable'
import type { ExecutionEnv } from '@earendil-works/pi-durable/env'

import { publishFileNoClobber } from '@main/ai/tools/assistantFileSafety'
import { runPathMutationExclusive } from '@main/services/file'
import {
  createContentHasher,
  openReadableFileSnapshot,
  prepareAtomicWrite,
  canonicalizePathForContainment,
  isOutsidePath
} from '@main/utils/file'
import type { ContentHash } from '@shared/data/types/file'
import { AbsoluteFilePathSchema, type AbsoluteFilePath } from '@shared/types/file'

const FILE_TOOLS = new Set(['read', 'edit', 'write'])
const MAX_BASELINES = 128
const MAX_BASELINE_BYTES = 50 * 1024 * 1024
const CONFLICT = 'workspace_file_conflict'
const CHANGED =
  'The file changed since it was read. Read it again to revise it, or use write with an explicitly chosen new path.'
const READ_FIRST = 'Read the current file before replacing it, or use write with an explicitly chosen new path.'
const OUTSIDE_WORKSPACE = 'This delivery can write only in its selected workspace.'
const DELIVERY_UNAVAILABLE = 'This delivery is unavailable to the current tool call.'

class WorkspaceWriteConflict extends Error {}

type Stamp = Pick<BigIntStats, 'dev' | 'ino' | 'mode' | 'size' | 'mtimeNs' | 'ctimeNs' | 'nlink'>
type Baseline = { path: AbsoluteFilePath; stamp: Stamp; hash: ContentHash }
type Scope = { deliveryId: string; isCurrent(): boolean }
type ScopeReader = (name: string, api: ToolExecutionApi, context: Context) => Promise<Scope | undefined>

function sameStamp(a: Stamp, b: Stamp): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.mode === b.mode &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs &&
    a.nlink === b.nlink
  )
}

function contains(root: string, candidate: string): boolean {
  return !isOutsidePath(path.relative(root, candidate))
}

async function fileStamp(target: AbsoluteFilePath): Promise<BigIntStats | undefined> {
  try {
    return await lstat(target, { bigint: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return undefined
  }
}

async function stableContentHash(target: AbsoluteFilePath, expected: Stamp, signal?: AbortSignal) {
  signal?.throwIfAborted()
  const snapshot = await openReadableFileSnapshot(target)
  try {
    if (snapshot.dev !== expected.dev || snapshot.ino !== expected.ino || BigInt(snapshot.size) !== expected.size)
      throw new WorkspaceWriteConflict(CHANGED)
    const hasher = createContentHasher()
    let bytes = 0
    for await (const chunk of snapshot.createReadStream()) {
      signal?.throwIfAborted()
      hasher.update(chunk)
      bytes += chunk.length
    }
    const after = await fileStamp(target)
    if (!after || !sameStamp(after, expected) || bytes !== snapshot.size) throw new WorkspaceWriteConflict(CHANGED)
    return hasher.digest()
  } finally {
    await snapshot.close()
  }
}

async function assertBaseline(baseline: Baseline, signal?: AbortSignal) {
  const before = await fileStamp(baseline.path)
  if (!before?.isFile() || !sameStamp(before, baseline.stamp)) throw new WorkspaceWriteConflict(CHANGED)
  if ((await stableContentHash(baseline.path, before, signal)) !== baseline.hash)
    throw new WorkspaceWriteConflict(CHANGED)
}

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

export function guardWorkspaceFileTools(
  cwd: string,
  stagingRoot: string,
  readScope: ScopeReader,
  assertWritePath: (requested: string, physical: string) => Promise<void>
): (tool: ToolRegistration) => ToolRegistration {
  let workspace: { path: string; dev: bigint; ino: bigint } | undefined
  let delivery: string | undefined
  const baselines = new Map<string, Baseline>()
  const observed = new Map<string, string>()

  return (tool) => {
    if (!isWorkspaceFileTool(tool.name)) return tool
    return {
      ...tool,
      async execute(args, api, context) {
        const scope = await readScope(tool.name, api, context)
        const env = api.env
        if (!scope) return tool.execute(args, api, context)
        if (!env) throw new Error(DELIVERY_UNAVAILABLE)
        const signal = context.abortSignal

        const assertScope = () => {
          signal?.throwIfAborted()
          if (!scope.isCurrent()) throw new Error(DELIVERY_UNAVAILABLE)
        }
        async function workspaceRoot() {
          const physical = await realpath(cwd)
          const stamp = await lstat(physical, { bigint: true })
          workspace ??= { path: physical, dev: stamp.dev, ino: stamp.ino }
          if (
            !stamp.isDirectory() ||
            workspace.path !== physical ||
            workspace.dev !== stamp.dev ||
            workspace.ino !== stamp.ino
          )
            throw new Error(DELIVERY_UNAVAILABLE)
          return physical
        }
        async function guardedPath(requested: string) {
          const root = await workspaceRoot()
          const physical = await canonicalizePathForContainment(requested, { allowMissing: true })
          if (!physical || !contains(root, physical) || root === physical) throw new Error(OUTSIDE_WORKSPACE)
          return AbsoluteFilePathSchema.parse(physical)
        }
        function remember(requested: string, baseline: Baseline) {
          if (baselines.size >= MAX_BASELINES) baselines.delete(baselines.keys().next().value!)
          if (observed.size >= MAX_BASELINES) observed.delete(observed.keys().next().value!)
          baselines.set(baseline.path, baseline)
          observed.set(requested, baseline.path)
        }

        try {
          assertScope()
          if (delivery !== scope.deliveryId) {
            delivery = scope.deliveryId
            baselines.clear()
            observed.clear()
          }

          if (tool.name === 'read') {
            let read: { requested: string; baseline: Baseline } | undefined
            const result = await tool.execute(
              args,
              {
                ...api,
                env: withEnvironment(env, {
                  async openBinaryReader(requested, options, childContext) {
                    const root = await workspaceRoot()
                    const physical = await canonicalizePathForContainment(requested, { allowMissing: false })
                    if (!physical || !contains(root, physical)) {
                      if (contains(cwd, requested) && physical) throw new Error(OUTSIDE_WORKSPACE)
                      return env.openBinaryReader(requested, options, childContext)
                    }
                    const target = AbsoluteFilePathSchema.parse(physical)
                    const before = await fileStamp(target)
                    if (before?.isFile() && before.nlink === 1n && before.size <= MAX_BASELINE_BYTES) {
                      const hash = await stableContentHash(target, before, signal)
                      read = { requested, baseline: { path: target, stamp: before, hash } }
                    }
                    assertScope()
                    return env.openBinaryReader(target, { ...options, noFollow: true }, childContext)
                  }
                })
              },
              context
            )
            assertScope()
            if (read && result.kind === undefined && !result.isError) {
              if ((await guardedPath(read.requested)) !== read.baseline.path) throw new WorkspaceWriteConflict(CHANGED)
              await assertBaseline(read.baseline, signal)
              assertScope()
              if (delivery === scope.deliveryId) remember(read.requested, read.baseline)
            }
            return result
          }

          // Capture before Pi's same-file queue so a queued writer cannot inherit a newer read.
          const known = new Map(baselines)
          const aliases = new Map(observed)
          async function restoreTarget(requested: string) {
            const target = await guardedPath(requested)
            const previous = aliases.get(requested)
            if (previous && previous !== target) throw new WorkspaceWriteConflict(CHANGED)
            return target
          }
          return await tool.execute(
            args,
            {
              ...api,
              env: withEnvironment(env, {
                async readTextFile(requested, childContext) {
                  const target = await restoreTarget(requested)
                  const baseline = known.get(target)
                  if (!baseline) throw new WorkspaceWriteConflict(READ_FIRST)
                  await assertBaseline(baseline, signal)
                  assertScope()
                  return env.readTextFile(target, childContext)
                },
                async writeFile(requested, content) {
                  const target = await restoreTarget(requested)
                  const baseline = known.get(target)
                  await assertWritePath(requested, target)
                  const validateTarget = async () => {
                    if ((await restoreTarget(requested)) !== target) throw new WorkspaceWriteConflict(CHANGED)
                    await assertWritePath(requested, target)
                    assertScope()
                  }

                  if (baseline) {
                    await assertBaseline(baseline, signal)
                    await access(target, constants.W_OK)
                    const prepared = await prepareAtomicWrite(target, content, {
                      mode: Number(baseline.stamp.mode & 0o777n)
                    })
                    try {
                      await runPathMutationExclusive(() =>
                        prepared.commit(async () => {
                          await validateTarget()
                          await assertBaseline(baseline, signal)
                          assertScope()
                        })
                      )
                    } finally {
                      await prepared.abort()
                    }
                  } else {
                    if (await fileStamp(target)) throw new WorkspaceWriteConflict(READ_FIRST)
                    await validateTarget()
                    await mkdir(path.dirname(target), { recursive: true })
                    await validateTarget()
                    await mkdir(stagingRoot, { recursive: true })
                    const directory = await mkdtemp(path.join(stagingRoot, 'pa-write-'))
                    try {
                      const staged = AbsoluteFilePathSchema.parse(path.join(directory, 'candidate'))
                      await writeFile(staged, content, { flag: 'wx', signal })
                      await runPathMutationExclusive(() =>
                        publishFileNoClobber(staged, target, { signal, validateTarget })
                      )
                    } catch (error) {
                      if ((error as NodeJS.ErrnoException).code === 'EEXIST')
                        throw new WorkspaceWriteConflict(READ_FIRST)
                      throw error
                    } finally {
                      await rm(directory, { recursive: true, force: true })
                    }
                  }
                  return { ok: true, value: undefined }
                }
              })
            },
            context
          )
        } catch (error) {
          if (!(error instanceof WorkspaceWriteConflict)) throw error
          return {
            output: [{ type: 'text', text: error.message }],
            diagnostics: [{ severity: 'error', code: CONFLICT, message: error.message }],
            isError: true
          }
        }
      }
    }
  }
}
