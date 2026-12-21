import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'

import { loggerService } from '@logger'

const logger = loggerService.withContext('LinuxRelaunch')

// Wait for the single-instance lock to be released. Never interpolate user arguments into shell code.
const waitForExit =
  'pid=$1; shift; i=0; while kill -0 "$pid" 2>/dev/null && [ "$i" -lt 350 ]; do sleep 0.1; i=$((i+1)); done; exec "$@"'

function noNewPrivileges(status: string) {
  return /^NoNewPrivs:[ \t]*([01])[ \t]*$/m.exec(status)?.[1]
}

function delegateToSession(args: string[]): boolean {
  const command = '/usr/bin/systemd-run'
  try {
    fs.accessSync(command, fs.constants.X_OK)
    if (!process.env.DBUS_SESSION_BUS_ADDRESS) fs.accessSync(`/run/user/${process.getuid?.()}/bus`)
    const env = ['DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS'].flatMap(
      (key) => (process.env[key] ? [`--setenv=${key}=${process.env[key]}`] : [])
    )
    const result = spawnSync(
      command,
      ['--user', '--collect', '--no-block', '--same-dir', '--expand-environment=no', ...env, '--', '/bin/sh', ...args],
      { timeout: 5000, encoding: 'utf8' }
    )
    if (result.status === 0) return true
    logger.warn('Session relaunch failed', result.error ?? { status: result.status, stderr: result.stderr })
  } catch (error) {
    logger.warn('Session relaunch unavailable', error as Error)
  }
  return false
}

export function relaunchOnLinux(options?: Electron.RelaunchOptions): boolean {
  const executable = (options?.execPath ?? process.execPath).replace(/ \(deleted\)$/, '')
  const args = ['-c', waitForExit, '_', String(process.pid), executable, ...(options?.args ?? process.argv.slice(1))]
  try {
    if (noNewPrivileges(fs.readFileSync('/proc/self/status', 'utf8')) === '1' && delegateToSession(args)) return true
  } catch (error) {
    logger.warn('Cannot read process status', error as Error)
  }
  try {
    const child = spawn('/bin/sh', args, { detached: true, stdio: 'ignore', env: process.env, cwd: process.cwd() })
    child.once('error', (error) => logger.error('Linux relaunch failed', error))
    child.unref()
    return true
  } catch (error) {
    logger.error('Cannot start Linux relaunch helper', error as Error)
    return false
  }
}
