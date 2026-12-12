import { isAbsolute, normalize } from 'node:path'

import type { SandboxSpec } from '../types.js'
import { SandboxError } from './SandboxError.js'

export function validateSpec(spec: SandboxSpec): SandboxSpec {
  const invalid = () => {
    throw new SandboxError('INVALID_SPEC', 'Invalid sandbox specification')
  }
  const string = (value: unknown): value is string => typeof value === 'string' && !value.includes('\0')
  const path = (value: unknown) =>
    string(value) &&
    isAbsolute(value) &&
    normalize(value) === value &&
    (process.platform !== 'win32' || (/^[a-z]:\\/i.test(value) && !value.slice(2).includes(':'))) &&
    ![...value].some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)
  if (!spec || !string(spec.ownerId) || !spec.ownerId || !string(spec.environmentId) || !string(spec.runtimeProfileId))
    invalid()
  if (
    !spec.command ||
    !path(spec.command.executable) ||
    !path(spec.command.cwd) ||
    !Array.isArray(spec.command.args) ||
    !spec.command.args.every(string) ||
    !spec.command.env ||
    Object.entries(spec.command.env).some(([key, value]) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || !string(value))
  )
    invalid()
  if (
    !spec.filesystem ||
    ['read', 'write', 'denyRead', 'denyWrite'].some((key) => {
      const paths = spec.filesystem[key as keyof SandboxSpec['filesystem']]
      return !Array.isArray(paths) || !paths.every(path)
    })
  )
    invalid()
  if (
    spec.mounts !== undefined &&
    (!Array.isArray(spec.mounts) ||
      spec.mounts.some(
        (mount) =>
          !mount || !path(mount.source) || !path(mount.target) || !['read', 'read-write'].includes(mount.access)
      ))
  )
    invalid()
  if (
    !spec.network ||
    !['deny', 'proxy', 'unrestricted'].includes(spec.network.mode) ||
    !['none', 'dedicated', 'stdio'].includes(spec.channel) ||
    !spec.limits
  )
    invalid()
  if (spec.network.mode === 'proxy') {
    if (
      !Array.isArray(spec.network.targets) ||
      spec.network.targets.length > 64 ||
      spec.network.targets.some(
        (target) =>
          !target ||
          typeof target.host !== 'string' ||
          !/^(?:[a-zA-Z0-9](?:[a-zA-Z0-9.-]*[a-zA-Z0-9])?|\[[a-fA-F0-9:]+\])$/.test(target.host) ||
          !Number.isInteger(target.port) ||
          target.port < 1 ||
          target.port > 65535
      )
    )
      invalid()
    if (spec.network.upstreamProxyUrl !== undefined) {
      if (
        !string(spec.network.upstreamProxyUrl) ||
        spec.network.upstreamProxyUrl.length > 2048 ||
        [...spec.network.upstreamProxyUrl].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)
      )
        invalid()
      const parsed = URL.parse(spec.network.upstreamProxyUrl)
      if (
        !parsed ||
        !['http:', 'https:', 'socks4:', 'socks4a:', 'socks5:', 'socks5h:'].includes(parsed.protocol) ||
        !parsed.hostname ||
        parsed.hash
      )
        invalid()
    }
    if (spec.network.upstreamProxyCa !== undefined) {
      if (
        !Array.isArray(spec.network.upstreamProxyCa) ||
        spec.network.upstreamProxyCa.length === 0 ||
        spec.network.upstreamProxyCa.length > 512 ||
        spec.network.upstreamProxyCa.some(
          (pem) =>
            !string(pem) || pem.length === 0 || pem.length > 65536 || !pem.includes('-----BEGIN CERTIFICATE-----')
        )
      )
        invalid()
    }
  }
  for (const key of [
    'startupTimeoutMs',
    'stopGraceMs',
    'stopTimeoutMs',
    'cleanupTimeoutMs',
    'ioDrainTimeoutMs',
    'ioBufferBytes'
  ] as const) {
    if (!Number.isSafeInteger(spec.limits[key]) || spec.limits[key] <= 0) invalid()
  }
  for (const value of Object.values(spec.limits)) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value <= 0 || value > 2147483647)) invalid()
  }
  if (spec.limits.stopGraceMs >= spec.limits.stopTimeoutMs) invalid()
  const copy: SandboxSpec = {
    ownerId: spec.ownerId,
    environmentId: spec.environmentId,
    runtimeProfileId: spec.runtimeProfileId,
    command: {
      executable: spec.command.executable,
      args: [...spec.command.args],
      cwd: spec.command.cwd,
      env: { ...spec.command.env }
    },
    filesystem: {
      read: [...spec.filesystem.read],
      write: [...spec.filesystem.write],
      denyRead: [...spec.filesystem.denyRead],
      denyWrite: [...spec.filesystem.denyWrite]
    },
    ...(spec.mounts ? { mounts: spec.mounts.map(({ source, target, access }) => ({ source, target, access })) } : {}),
    network:
      spec.network.mode === 'proxy'
        ? {
            mode: 'proxy',
            targets: spec.network.targets.map(({ host, port }) => ({ host, port })),
            ...(spec.network.upstreamProxyUrl !== undefined ? { upstreamProxyUrl: spec.network.upstreamProxyUrl } : {}),
            ...(spec.network.upstreamProxyCa !== undefined
              ? { upstreamProxyCa: [...spec.network.upstreamProxyCa] }
              : {})
          }
        : { mode: spec.network.mode },
    channel: spec.channel,
    limits: { ...spec.limits }
  }
  function freeze(value: object) {
    Object.values(value).forEach((child) => {
      if (child && typeof child === 'object') freeze(child)
    })
    Object.freeze(value)
  }
  freeze(copy)
  return copy
}
