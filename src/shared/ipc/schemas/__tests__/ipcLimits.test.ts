import { describe, expect, it } from 'vitest'

import {
  FILE_IPC_MAX_BATCH_BYTES_TOTAL,
  FILE_IPC_MAX_BYTES_PER_ENTRY,
  MCP_PACKAGE_UPLOAD_MAX_BYTES
} from '../../limits'
import { fileRequestSchemas } from '../file'
import { mcpRequestSchemas } from '../mcp'

const UUID = '019606a0-0000-7000-8000-000000000003'

const bytesItem = (data: Uint8Array) => ({
  source: 'bytes' as const,
  data,
  name: 'pasted',
  ext: 'png',
  cleanupPolicy: 'manual' as const
})

describe('IPC byte-transfer size guards (#18945)', () => {
  describe('mcp.package.upload_dxt / upload_mcpb', () => {
    it.each(['mcp.package.upload_dxt', 'mcp.package.upload_mcpb'] as const)(
      'accepts a package within the limit on %s',
      (route) => {
        const input = { buffer: new ArrayBuffer(1024), fileName: 'server.dxt' }
        expect(mcpRequestSchemas[route].input.safeParse(input).success).toBe(true)
      }
    )

    it.each(['mcp.package.upload_dxt', 'mcp.package.upload_mcpb'] as const)(
      'rejects a package over the limit on %s',
      (route) => {
        const input = { buffer: new ArrayBuffer(MCP_PACKAGE_UPLOAD_MAX_BYTES + 1), fileName: 'server.dxt' }
        const result = mcpRequestSchemas[route].input.safeParse(input)
        expect(result.success).toBe(false)
        if (!result.success) {
          expect(result.error.issues[0]?.message).toMatch('package exceeds max size')
        }
      }
    )
  })

  describe('file.batch_create_internal_entries', () => {
    const route = fileRequestSchemas['file.batch_create_internal_entries']

    it('accepts small bytes entries', () => {
      expect(route.input.safeParse({ items: [bytesItem(new Uint8Array([1, 2, 3]))] }).success).toBe(true)
    })

    it('rejects a single entry over the per-entry cap', () => {
      const result = route.input.safeParse({
        items: [bytesItem(new Uint8Array(FILE_IPC_MAX_BYTES_PER_ENTRY + 1))]
      })
      expect(result.success).toBe(false)
      if (!result.success) {
        expect(result.error.issues[0]?.message).toMatch('bytes exceed max size')
      }
    })

    it('accepts a batch under the total cap', () => {
      const fortyMiB = 40 * 1024 * 1024
      expect(
        route.input.safeParse({ items: [bytesItem(new Uint8Array(fortyMiB)), bytesItem(new Uint8Array(fortyMiB))] })
          .success
      ).toBe(true)
    })

    it('rejects a batch over the total cap even when every entry is under the per-entry cap', () => {
      const fortyMiB = 40 * 1024 * 1024
      const result = route.input.safeParse({
        items: [
          bytesItem(new Uint8Array(fortyMiB)),
          bytesItem(new Uint8Array(fortyMiB)),
          bytesItem(new Uint8Array(fortyMiB))
        ]
      })
      expect(result.success).toBe(false)
      if (!result.success) {
        expect(result.error.issues.map((issue) => issue.message)).toContain('batch bytes exceed max size')
      }
      expect(3 * fortyMiB).toBeGreaterThan(FILE_IPC_MAX_BATCH_BYTES_TOTAL)
    })

    it('leaves the path branch unbounded by byte caps', () => {
      expect(
        route.input.safeParse({
          items: [{ source: 'path', path: '/tmp/import.md', cleanupPolicy: 'manual' as const }]
        }).success
      ).toBe(true)
    })
  })

  describe('file.write_if_unchanged', () => {
    const route = fileRequestSchemas['file.write_if_unchanged']

    it('rejects data over the per-entry cap', () => {
      const result = route.input.safeParse({
        handle: { kind: 'entry', entryId: UUID },
        data: new Uint8Array(FILE_IPC_MAX_BYTES_PER_ENTRY + 1),
        expectedVersion: { mtime: 1, size: 1 }
      })
      expect(result.success).toBe(false)
      if (!result.success) {
        expect(result.error.issues[0]?.message).toMatch('bytes exceed max size')
      }
    })
  })
})
