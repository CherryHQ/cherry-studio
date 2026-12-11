import { createHash, randomBytes } from 'node:crypto'

import {
  type CherryAccount,
  createCherryAccount,
  type RegionRegistration
} from '@cherryinternal/accounts-portal/client'
import { app, net } from 'electron'

import { CALLBACK_PATH, LOOPBACK_HOST } from './CherryCloudLoopbackCallback'

const REQUEST_TIMEOUT_MS = 30_000

/** Platform names as config-service registers them; Cloud device records use `darwin` for macOS. */
function desktopPlatform(): 'windows' | 'macos' | 'linux' {
  if (process.platform === 'win32') return 'windows'
  if (process.platform === 'darwin') return 'macos'
  if (process.platform === 'linux') return 'linux'
  throw new Error(`Cherry Cloud login is not supported on ${process.platform}`)
}

/** The registered loopback callback with the port this login listens on. */
function loopbackRedirect(registration: RegionRegistration, port: number): string {
  const url = new URL(registration.redirectUri)
  if (url.protocol !== 'http:' || url.hostname !== LOOPBACK_HOST || url.pathname !== CALLBACK_PATH) {
    throw new Error('Cherry Cloud desktop callback is not registered for this region')
  }
  url.port = String(port)
  return url.toString()
}

/**
 * One sign-in through accounts-portal. The identity tokens stay in memory:
 * the desktop keeps only the Cherry Cloud session they are exchanged for.
 * Cancelling the sign-in aborts every request it has in flight.
 */
export function createPortalSignIn(callbackPort: number, cancelled: AbortSignal): CherryAccount {
  const values = new Map<string, string>()
  const configOrigin = import.meta.env.MAIN_VITE_CHERRY_CONFIG_ORIGIN?.trim()
  return createCherryAccount({
    client: 'community_desktop',
    platform: desktopPlatform(),
    ...(configOrigin ? { configOrigin } : {}),
    appVersion: app.getVersion().replace(/^v/, ''),
    redirectUri: (registration) => loopbackRedirect(registration, callbackPort),
    storage: {
      get: async (key) => values.get(key) ?? null,
      set: async (key, value) => {
        values.set(key, value)
      },
      delete: async (key) => {
        values.delete(key)
      }
    },
    crypto: {
      randomBytes: (length) => new Uint8Array(randomBytes(length)),
      sha256: async (data) => new Uint8Array(createHash('sha256').update(data).digest())
    },
    fetch: (input, init) => {
      const signals = [cancelled, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]
      if (init?.signal) signals.push(init.signal)
      return net.fetch(input instanceof Request ? input : String(input), {
        ...init,
        signal: AbortSignal.any(signals)
      })
    }
  })
}
