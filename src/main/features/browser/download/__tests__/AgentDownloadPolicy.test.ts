import { afterEach, describe, expect, it, vi } from 'vitest'

const { lookupMock } = vi.hoisted(() => ({
  lookupMock: vi.fn(async (hostname: string) => {
    if (hostname === 'rebound.example') return [{ address: '127.0.0.1', family: 4 }]
    if (hostname === 'mixed.example')
      return [
        { address: '93.184.216.34', family: 4 },
        { address: '127.0.0.1', family: 4 }
      ]
    return [{ address: '93.184.216.34', family: 4 }]
  })
}))

vi.mock('node:dns/promises', () => ({
  lookup: lookupMock
}))

import {
  AGENT_DOWNLOAD_MAX_BYTES,
  AGENT_SESSION_QUOTA_BYTES,
  evaluateAgentDownloadPolicy,
  isBlockedDownloadUrl,
  sanitizeDownloadFilename,
  validateDownloadUrlPreRequest
} from '../AgentDownloadPolicy'

describe('AgentDownloadPolicy', () => {
  afterEach(() => {
    vi.clearAllMocks()
  })

  it('sanitizes traversal segments, control bytes, leading dots, and long filenames', () => {
    expect(sanitizeDownloadFilename('../../etc/passwd\u0000.txt')).toBe('passwd_.txt')
    expect(sanitizeDownloadFilename('..')).toBe('download')
    expect(sanitizeDownloadFilename('.zshrc')).toBe('zshrc')
    expect(sanitizeDownloadFilename('', 'https://example.com/files/report', 'application/pdf')).toBe('report.pdf')
    const longName = `${'a'.repeat(240)}.pdf`
    expect(sanitizeDownloadFilename(longName).length).toBeLessThanOrEqual(180)
    expect(sanitizeDownloadFilename(longName).endsWith('.pdf')).toBe(true)
  })

  it('blocks SSRF targets, local addresses, and forbidden schemes', () => {
    expect(isBlockedDownloadUrl('file:///etc/passwd').blocked).toBe(true)
    expect(isBlockedDownloadUrl('http://127.0.0.1/secret.pdf').blocked).toBe(true)
    expect(isBlockedDownloadUrl('http://localhost:8080/a.json').blocked).toBe(true)
    expect(isBlockedDownloadUrl('https://169.254.169.254/latest/meta-data').blocked).toBe(true)
    expect(isBlockedDownloadUrl('https://192.168.1.10/report.pdf').blocked).toBe(true)
    expect(isBlockedDownloadUrl('https://[::1]/report.pdf').blocked).toBe(true)
    expect(isBlockedDownloadUrl('https://example.com/report.pdf').blocked).toBe(false)
    expect(isBlockedDownloadUrl('blob:https://example.com/1234').blocked).toBe(false)
  })

  it('blocks dangerous pages, Chromium danger warnings, executables, and exhausted quotas', () => {
    expect(
      evaluateAgentDownloadPolicy({
        url: 'https://example.com/report.pdf',
        sourceUrl: 'https://example.com',
        sourceSecurityLevel: 'dangerous'
      }).decision
    ).toBe('block')

    expect(
      evaluateAgentDownloadPolicy({
        url: 'https://example.com/report.pdf',
        sourceUrl: 'https://example.com',
        dangerType: 'dangerous-file'
      }).decision
    ).toBe('block')

    for (const filename of ['installer.dmg', 'setup.exe', 'run.sh', 'ext.crx']) {
      expect(
        evaluateAgentDownloadPolicy({
          url: `https://example.com/${filename}`,
          suggestedFilename: filename,
          sourceUrl: 'https://example.com'
        }).decision
      ).toBe('block')
    }

    expect(
      evaluateAgentDownloadPolicy({
        url: 'https://example.com/report.pdf',
        sourceUrl: 'https://example.com',
        sessionUsedBytes: AGENT_SESSION_QUOTA_BYTES
      }).decision
    ).toBe('block')
  })

  it('requires approval for cross-origin, cleartext HTTP, archives, unknown types, and oversized files', () => {
    expect(
      evaluateAgentDownloadPolicy({
        url: 'https://other.example.org/report.pdf',
        sourceUrl: 'https://app.example.com/dashboard',
        sourceSecurityLevel: 'secure'
      }).decision
    ).toBe('require_approval')

    expect(
      evaluateAgentDownloadPolicy({
        url: 'http://example.com/report.pdf',
        sourceUrl: 'http://example.com/',
        sourceSecurityLevel: 'warning'
      }).decision
    ).toBe('require_approval')

    expect(
      evaluateAgentDownloadPolicy({
        url: 'https://example.com/bundle.zip',
        sourceUrl: 'https://example.com',
        sourceSecurityLevel: 'secure'
      }).decision
    ).toBe('require_approval')

    expect(
      evaluateAgentDownloadPolicy({
        url: 'https://example.com/data.bin',
        sourceUrl: 'https://example.com',
        sourceSecurityLevel: 'secure'
      }).decision
    ).toBe('require_approval')

    expect(
      evaluateAgentDownloadPolicy({
        url: 'https://example.com/huge.pdf',
        sourceUrl: 'https://example.com',
        sourceSecurityLevel: 'secure',
        totalBytes: AGENT_DOWNLOAD_MAX_BYTES + 1
      }).decision
    ).toBe('require_approval')
  })

  it('auto-allows same-origin safe documents on non-dangerous HTTPS pages', () => {
    const result = evaluateAgentDownloadPolicy({
      url: 'https://example.com/exports/statement.pdf',
      sourceUrl: 'https://example.com/billing',
      sourceSecurityLevel: 'secure',
      totalBytes: 1024 * 1024
    })
    expect(result.decision).toBe('allow')
    expect(result.sanitizedFilename).toBe('statement.pdf')
    expect(result.maxBytes).toBe(AGENT_DOWNLOAD_MAX_BYTES)
  })

  it('blocks private redirect hops in urlChain and DNS-rebound targets pre-request', async () => {
    expect(
      evaluateAgentDownloadPolicy({
        url: 'https://example.com/report.pdf',
        urlChain: ['https://10.0.0.5/internal', 'https://example.com/report.pdf'],
        sourceUrl: 'https://example.com',
        sourceSecurityLevel: 'secure'
      }).decision
    ).toBe('block')

    await expect(validateDownloadUrlPreRequest('https://rebound.example/a.pdf')).resolves.toMatchObject({
      blocked: true
    })
    await expect(validateDownloadUrlPreRequest('https://mixed.example/a.pdf')).resolves.toMatchObject({
      blocked: true
    })
    await expect(validateDownloadUrlPreRequest('https://example.com/a.pdf')).resolves.toEqual({ blocked: false })
  })
})
