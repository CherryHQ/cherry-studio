import { describe, expect, it, vi } from 'vitest'

import { IpcError } from '@shared/ipc/errors/IpcError'
import {
  BACKUP_ACTIVE_WRITERS_ERROR_CODE,
  BACKUP_BACKGROUND_TASKS_ERROR_CODE,
  BACKUP_CONFIGURATION_CONFLICT,
  BACKUP_CONFIGURATION_INCOMPATIBLE,
  BACKUP_CONFIGURATION_INVALID,
  BACKUP_DISK_FULL_ERROR_CODE,
  BACKUP_OPERATION_BUSY_ERROR_CODE
} from '@shared/types/backup'

import { getLocalizedBackupErrorMessage } from '../backup'

const mocks = vi.hoisted(() => ({
  t: vi.fn((key: string, options?: { available?: string }) =>
    options?.available ? `localized:${key}:${options.available}` : `localized:${key}`
  )
}))

vi.mock('@renderer/i18n/resolver', () => ({
  default: { t: mocks.t }
}))

describe('getLocalizedBackupErrorMessage', () => {
  it('prefers structured disk space to the legacy message', () => {
    const error = new IpcError(BACKUP_DISK_FULL_ERROR_CODE, 'BACKUP_DISK_FULL:1', { availableBytes: 536870912 })
    expect(getLocalizedBackupErrorMessage(error)).toBe('localized:backup.error.disk_full_with_available:512 MB')
  })

  it.each([
    [BACKUP_OPERATION_BUSY_ERROR_CODE, 'backup.error.operation_busy'],
    [BACKUP_ACTIVE_WRITERS_ERROR_CODE, 'backup.error.active_data_writers'],
    [BACKUP_BACKGROUND_TASKS_ERROR_CODE, 'backup.error.background_tasks'],
    [BACKUP_CONFIGURATION_INVALID, 'backup.error.configuration_invalid'],
    [BACKUP_CONFIGURATION_INCOMPATIBLE, 'backup.error.configuration_incompatible'],
    [BACKUP_CONFIGURATION_CONFLICT, 'backup.error.configuration_conflict']
  ])('maps %s to its localized message for both IPC channels', (code, key) => {
    expect(getLocalizedBackupErrorMessage(new IpcError(code, 'BACKUP_DISK_FULL:1'))).toBe(`localized:${key}`)
    expect(getLocalizedBackupErrorMessage(new Error(`IPC failure: ${code}: safe diagnostic`))).toBe(`localized:${key}`)
  })
  it('maps a WebDAV upload size rejection after IPC without exposing the server response', () => {
    expect(
      getLocalizedBackupErrorMessage(new Error('Error invoking remote method: BACKUP_WEBDAV_TOO_LARGE: HTTP 413'))
    ).toBe('localized:backup.error.webdav_too_large')
  })

  it('maps the active-writer code without exposing the raw English error', () => {
    const result = getLocalizedBackupErrorMessage(
      new Error(`Error invoking remote method: ${BACKUP_ACTIVE_WRITERS_ERROR_CODE}: A conversation is still running.`)
    )

    expect(result).toBe('localized:backup.error.active_data_writers')
    expect(result).not.toContain(BACKUP_ACTIVE_WRITERS_ERROR_CODE)
    expect(result).not.toContain('conversation')
  })

  it.each(['message.backup.failed', 'message.restore.failed'] as const)(
    'explains unfinished background tasks instead of the generic %s fallback after IPC',
    (fallback) => {
      const error = new Error(
        `Error invoking remote method 'backup:backupToLocalDir': Error: ${BACKUP_BACKGROUND_TASKS_ERROR_CODE}: Background data writes did not quiesce in time.`
      )
      expect(getLocalizedBackupErrorMessage(error, fallback)).toBe('localized:backup.error.background_tasks')
    }
  )

  it.each([
    Object.assign(new Error('copy failed'), { code: 'ENOSPC' }),
    new Error('Error invoking remote method: ENOSPC: no space left on device')
  ])('maps disk-full failures to an actionable localized error', (error) => {
    expect(getLocalizedBackupErrorMessage(error)).toBe('localized:backup.error.disk_full')
  })

  it('includes the available space reported by the failing filesystem', () => {
    const error = new Error(`Error invoking remote method: ${BACKUP_DISK_FULL_ERROR_CODE}:536870912`)

    expect(getLocalizedBackupErrorMessage(error)).toBe('localized:backup.error.disk_full_with_available:512 MB')
  })

  it('uses the operation-neutral disk-full error for restore failures', () => {
    expect(
      getLocalizedBackupErrorMessage(
        new Error('Error invoking remote method: ENOSPC: no space left on device'),
        'message.restore.failed'
      )
    ).toBe('localized:backup.error.disk_full')
  })

  it('uses the localized fallback for other errors', () => {
    expect(getLocalizedBackupErrorMessage(new Error('Disk is full'), 'message.restore.failed')).toBe(
      'localized:message.restore.failed'
    )
  })

  it('maps Node TLS verification failures to the WebDAV self-signed guidance when hinted', () => {
    // Real message text Node emits for the certificate errors we claim to catch.
    expect(
      getLocalizedBackupErrorMessage(new Error('unable to verify the first certificate'), undefined, {
        tlsCertificateHint: true
      })
    ).toBe('localized:backup.error.webdav_tls_certificate')
    expect(
      getLocalizedBackupErrorMessage(new Error('DEPTH_ZERO_SELF_SIGNED_CERT: self-signed certificate'), undefined, {
        tlsCertificateHint: true
      })
    ).toBe('localized:backup.error.webdav_tls_certificate')
    expect(
      getLocalizedBackupErrorMessage(new Error('unable to get local issuer certificate'), undefined, {
        tlsCertificateHint: true
      })
    ).toBe('localized:backup.error.webdav_tls_certificate')
    expect(
      getLocalizedBackupErrorMessage(new Error('unable to get issuer certificate'), undefined, {
        tlsCertificateHint: true
      })
    ).toBe('localized:backup.error.webdav_tls_certificate')
    // Chain failure spelled without hyphens: both spellings occur in the wild.
    expect(
      getLocalizedBackupErrorMessage(new Error('self signed certificate in certificate chain'), undefined, {
        tlsCertificateHint: true
      })
    ).toBe('localized:backup.error.webdav_tls_certificate')
  })

  it('does NOT advise the switch for expiry/hostname failures (they need a cert fix, not a bypass)', () => {
    expect(
      getLocalizedBackupErrorMessage(new Error('certificate has expired'), undefined, { tlsCertificateHint: true })
    ).toBe('localized:message.backup.failed')
    expect(
      getLocalizedBackupErrorMessage(
        new Error("Hostname/IP does not match certificate's altnames: example.com"),
        undefined,
        { tlsCertificateHint: true }
      )
    ).toBe('localized:message.backup.failed')
    expect(
      getLocalizedBackupErrorMessage(new Error('certificate is not yet valid'), undefined, { tlsCertificateHint: true })
    ).toBe('localized:message.backup.failed')
    expect(
      getLocalizedBackupErrorMessage(new Error('deepest certificate expiration check failed'), undefined, {
        tlsCertificateHint: true
      })
    ).toBe('localized:message.backup.failed')
  })

  it('does NOT give WebDAV guidance without the hint (S3/local transports must not see it)', () => {
    expect(getLocalizedBackupErrorMessage(new Error('unable to verify the first certificate'))).toBe(
      'localized:message.backup.failed'
    )
    expect(
      getLocalizedBackupErrorMessage(
        new Error('self-signed certificate in certificate chain'),
        'message.restore.failed'
      )
    ).toBe('localized:message.restore.failed')
  })

  it('keeps TLS wording distinct from transport failures that are not certificate problems', () => {
    expect(getLocalizedBackupErrorMessage(new Error('ECONNREFUSED connection refused'))).toBe(
      'localized:message.backup.failed'
    )
    expect(getLocalizedBackupErrorMessage(new Error('401 Unauthorized'))).toBe('localized:message.backup.failed')
  })
})
