import path from 'node:path'

import {
  type AgentSandboxMount,
  PODMAN_EXTRA_MOUNTS_ROOT,
  PODMAN_SKILLS_MOUNT_ROOT,
  PODMAN_WORKSPACE_MOUNT
} from '@shared/ai/agentSandbox'

export interface ResolvedPodmanMount {
  hostPath: string
  containerPath: string
  readOnly: boolean
  /** Mount category for diagnostics / prompt rendering. */
  kind: 'workspace' | 'extra' | 'skill'
}

function sanitizeMountSegment(raw: string, fallback: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '')
  return cleaned || fallback
}

function normalizePosixPath(p: string): string {
  const posix = path.posix.normalize(p.replaceAll('\\', '/'))
  if (posix.length > 1 && posix.endsWith('/')) return posix.slice(0, -1)
  return posix
}

function normalizeHostPath(p: string): string {
  const resolved = path.resolve(p)
  const root = path.parse(resolved).root
  if (resolved !== root && (resolved.endsWith('/') || resolved.endsWith('\\'))) {
    return resolved.slice(0, -1)
  }
  return resolved
}

function hostKey(p: string): string {
  return process.platform === 'win32' ? p.toLowerCase() : p
}

/**
 * Format a host path for Podman `-v host:container` arguments.
 * On Windows, `podman machine` accepts Windows paths (`C:\foo\bar`) directly or MSYS paths;
 * we pass `path.resolve(hostPath)` directly since Podman CLI on Windows handles drive letters
 * when using `--mount type=bind,source=...,target=...` (which avoids the `:` drive-letter split
 * ambiguity of `-v`).
 */
export function formatPodmanBindMountArg(mount: ResolvedPodmanMount): string {
  const parts = [`type=bind`, `source=${mount.hostPath}`, `target=${mount.containerPath}`]
  if (mount.readOnly) parts.push('readonly=true')
  return parts.join(',')
}

/**
 * Build the deterministic mount table for a Podman container session:
 * - Primary session workspace → `/workspace` (read-write)
 * - Extra user-configured mounts → `/mnt/<name>` (or custom `containerPath`)
 * - Skill directories → `/skills/<index>-<name>` (read-only)
 */
export function buildPodmanMountTable(options: {
  workspacePath: string
  extraMounts?: readonly AgentSandboxMount[]
  skillPaths?: readonly string[]
}): ResolvedPodmanMount[] {
  const mounts: ResolvedPodmanMount[] = []
  const usedContainerPaths = new Set<string>()
  const seenHostPaths = new Set<string>()

  const claimContainerPath = (desired: string): string => {
    const base = normalizePosixPath(desired.startsWith('/') ? desired : `/${desired}`)
    if (!usedContainerPaths.has(base)) {
      usedContainerPaths.add(base)
      return base
    }
    let idx = 2
    while (usedContainerPaths.has(`${base}-${idx}`)) idx += 1
    const unique = `${base}-${idx}`
    usedContainerPaths.add(unique)
    return unique
  }

  const workspaceHost = normalizeHostPath(options.workspacePath)
  mounts.push({
    hostPath: workspaceHost,
    containerPath: claimContainerPath(PODMAN_WORKSPACE_MOUNT),
    readOnly: false,
    kind: 'workspace'
  })
  seenHostPaths.add(hostKey(workspaceHost))

  for (const extra of options.extraMounts ?? []) {
    if (!extra.hostPath.trim()) continue
    const host = normalizeHostPath(extra.hostPath)
    if (seenHostPaths.has(hostKey(host))) continue
    seenHostPaths.add(hostKey(host))
    const target = extra.containerPath?.trim()
      ? normalizePosixPath(extra.containerPath.trim())
      : path.posix.join(PODMAN_EXTRA_MOUNTS_ROOT, sanitizeMountSegment(path.basename(host), 'mount'))
    mounts.push({
      hostPath: host,
      containerPath: claimContainerPath(target),
      readOnly: Boolean(extra.readOnly),
      kind: 'extra'
    })
  }

  for (const skillPath of options.skillPaths ?? []) {
    if (!skillPath.trim()) continue
    const host = normalizeHostPath(skillPath)
    if (seenHostPaths.has(hostKey(host))) continue
    seenHostPaths.add(hostKey(host))
    const target = path.posix.join(PODMAN_SKILLS_MOUNT_ROOT, sanitizeMountSegment(path.basename(host), 'skill'))
    mounts.push({
      hostPath: host,
      containerPath: claimContainerPath(target),
      readOnly: true,
      kind: 'skill'
    })
  }

  return mounts
}

/**
 * Bidirectional host ↔ container path mapper backed by a mount table.
 * Matches longest prefix first so nested mounts resolve to the most specific target.
 */
export class PodmanPathMapper {
  private readonly byHostLongestFirst: readonly ResolvedPodmanMount[]
  private readonly byContainerLongestFirst: readonly ResolvedPodmanMount[]

  constructor(readonly mounts: readonly ResolvedPodmanMount[]) {
    this.byHostLongestFirst = [...mounts].sort((a, b) => b.hostPath.length - a.hostPath.length)
    this.byContainerLongestFirst = [...mounts].sort((a, b) => b.containerPath.length - a.containerPath.length)
  }

  /** Map a host path inside a mounted root to its container POSIX path; returns `undefined` if outside mounts. */
  hostToContainer(hostPath: string): string | undefined {
    const normalized = normalizeHostPath(hostPath)
    const key = hostKey(normalized)
    for (const mount of this.byHostLongestFirst) {
      const mountKey = hostKey(mount.hostPath)
      if (key === mountKey) return mount.containerPath
      const sep = process.platform === 'win32' ? '\\' : '/'
      const prefix = mountKey.endsWith(sep) ? mountKey : `${mountKey}${sep}`
      if (key.startsWith(prefix)) {
        const rel = normalized.slice(mount.hostPath.length).replaceAll('\\', '/').replace(/^\/+/, '')
        return rel ? path.posix.join(mount.containerPath, rel) : mount.containerPath
      }
    }
    return undefined
  }

  /** Map a container POSIX path inside a mounted root back to its host path; returns `undefined` if outside mounts. */
  containerToHost(containerPath: string): string | undefined {
    const normalized = normalizePosixPath(containerPath)
    for (const mount of this.byContainerLongestFirst) {
      if (normalized === mount.containerPath) return mount.hostPath
      const prefix = mount.containerPath === '/' ? '/' : `${mount.containerPath}/`
      if (normalized.startsWith(prefix)) {
        const rel = normalized.slice(prefix.length)
        return rel ? path.join(mount.hostPath, ...rel.split('/')) : mount.hostPath
      }
    }
    return undefined
  }

  /** Convert an arbitrary path argument (host path, container path, or relative path) to a container path. */
  toContainerInput(inputPath: string): string {
    if (!inputPath) return inputPath
    // Already a POSIX container path under one of the mount roots or container-local path
    if (inputPath.startsWith('/')) {
      // Check if it's actually a host path (Linux/macOS host paths start with `/`)
      const mapped = this.hostToContainer(inputPath)
      if (mapped !== undefined) return mapped
      return inputPath
    }
    // Windows absolute path (e.g. `C:\...` or `\\server\...`)
    if (path.isAbsolute(inputPath)) {
      const mapped = this.hostToContainer(inputPath)
      if (mapped !== undefined) return mapped
    }
    return inputPath
  }
}
