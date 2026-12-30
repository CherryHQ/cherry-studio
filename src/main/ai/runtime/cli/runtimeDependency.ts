import { coerce, gte } from 'semver'

import { application } from '@application'
import { mergeBinaryExecutionEnv } from '@main/utils/binaryEnv'
import { findAllCommandsInEnv, findExecutableInEnv } from '@main/utils/commandResolver'
import { executeCommand } from '@main/utils/processRunner'
import type { BinaryToolSnapshot } from '@shared/types/binary'

export async function resolveRequiredRuntime(
  runtime: { executable: string; minimumVersion: string },
  env: Record<string, string>,
  preloadedSnapshot?: BinaryToolSnapshot
) {
  const [systemPath, snapshot, paths] = await Promise.all([
    findExecutableInEnv(runtime.executable, { env }),
    preloadedSnapshot !== undefined
      ? Promise.resolve(preloadedSnapshot)
      : application
          .get('BinaryManager')
          .getToolSnapshots([runtime.executable])
          .then((snapshots) => snapshots[runtime.executable]),
    findAllCommandsInEnv(runtime.executable, env)
  ])
  const candidates = [
    ...(systemPath ? [{ source: 'system' as const, path: systemPath }] : []),
    ...paths.filter((file) => file !== systemPath).map((file) => ({ source: 'system' as const, path: file })),
    ...(snapshot && snapshot.availability.source !== 'none' ? [snapshot.availability] : [])
  ]
  for (const candidate of candidates) {
    const version = await executeCommand(candidate.path, ['--version'], {
      env: candidate.source === 'mise' ? mergeBinaryExecutionEnv(env) : env,
      timeout: 3000,
      maxOutputBytes: 4096
    }).then(coerce, () => null)
    if (version && gte(version, runtime.minimumVersion)) return candidate
  }
  return undefined
}
