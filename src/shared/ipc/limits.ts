/**
 * Shared IPC byte-transfer limits.
 *
 * Large objects cross IPC via structured clone, which forces the sending and
 * receiving processes to hold complete copies simultaneously — peak memory
 * multiplies. These caps bound that peak. They live here (dependency-free) so
 * the zod route schemas, main-side services, and renderer pre-checks all share
 * one source of truth instead of hand-mirroring numbers.
 *
 * Defense in depth, in order:
 * 1. Renderer pre-checks (`file.size` / `blob.size` before `arrayBuffer()`) —
 *    the only layer that avoids the clone entirely.
 * 2. Zod route schemas — reject oversized payloads main-side with a clear error.
 * 3. Main-side service guards — protect legacy channels and untrusted callers.
 */

/**
 * Maximum accepted MCP package (`.dxt` / `.mcpb`) upload size. Packages are
 * the one known-legitimate large IPC payload (several MB to tens of MB), so
 * the cap is generous but finite.
 */
export const MCP_PACKAGE_UPLOAD_MAX_BYTES = 100 * 1024 * 1024

/** Maximum bytes for a single IPC-carried binary payload (one batch entry, one paste, one write). */
export const FILE_IPC_MAX_BYTES_PER_ENTRY = 50 * 1024 * 1024

/**
 * Maximum summed bytes across one `file.batch_create_internal_entries` call.
 * The per-call item cap (`FILE_IPC_MAX_BATCH_CREATE_ITEMS`) alone would still
 * admit 100 × 50 MiB in a single IPC message.
 */
export const FILE_IPC_MAX_BATCH_BYTES_TOTAL = 100 * 1024 * 1024

/** Whole megabytes, for user-facing error messages (`{{limit}} MB`). */
export const toMiB = (bytes: number): number => Math.floor(bytes / (1024 * 1024))

/**
 * Returns true when the UTF-8 encoding of `text` exceeds `limitBytes`.
 *
 * Counts bytes without materializing the full encoded buffer: `TextEncoder.encode`
 * on a 100 MB paste would allocate a second 100 MB buffer in the renderer just
 * to reject it. This walks UTF-16 code units (handling surrogate pairs and
 * lone surrogates like `TextEncoder` does) with an early exit once the cap is
 * exceeded, using only O(1) scratch space.
 */
export function exceedsUtf8ByteLimit(text: string, limitBytes: number): boolean {
  let bytes = 0
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code < 0x80) {
      bytes += 1
    } else if (code < 0x800) {
      bytes += 2
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4
        i++
      } else {
        // Lone high surrogate: TextEncoder emits U+FFFD (3 bytes).
        bytes += 3
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      // Lone low surrogate: TextEncoder emits U+FFFD (3 bytes).
      bytes += 3
    } else {
      bytes += 3
    }
    if (bytes > limitBytes) return true
  }
  return false
}
