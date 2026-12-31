/**
 * OKF (Open Knowledge Format) YAML frontmatter for app-written knowledge
 * snapshots (url + note). Flat, top-level keys — no app-private namespace — so
 * the file is a standard, portable OKF document: human-readable, agent-parseable
 * (see https://github.com/GoogleCloudPlatform/knowledge-catalog/blob/main/okf/SPEC.md).
 *
 * The block makes the file self-describing independently of any database row.
 * Serialize and strip must stay exact inverses: indexing reads the snapshot and
 * strips this block to recover the canonical `content.text`, so any drift would
 * make every snapshot hash as "modified". Because we always write the snapshot
 * with this block first, `strip` removes the single leading frontmatter block
 * unconditionally — the body (even one that itself begins with `---`) is kept
 * intact. Only snapshot readers call `strip`; user-uploaded files never do.
 */

/** One §5.1 `sources` entry. `resource` is REQUIRED inside the entry by the spec. */
// Data-layer counterpart (persisted item metadata): `KnowledgeSynthesisMeta` in
// `@shared/data/types/knowledge` — the format layer may accept a superset (`id`).
export interface OkfSourceEntry {
  /** Bundle-relative path (`/concept.md`) for same-base material, or a cross-base kb URI (`kb://<baseId>/<concept>.md`). */
  resource: string
  /** Stable id for §5.1 per-claim footnote attribution (optional). */
  id?: string
  /** Human-readable label of the referenced material. */
  title?: string
}

/** §5.2 `generated` / `verified` trust records: who/what, and when. */
export interface OkfTrustRecord {
  by: string
  at: string
}

export interface OkfFrontmatter {
  /** OKF-required: the kind of concept (e.g. 'URL', 'Note', 'Synthesis'). */
  type: string
  /** Human-readable display name (the page/note title). */
  title?: string
  /** URI uniquely identifying the underlying asset (the source URL). */
  resource?: string
  /** ISO 8601 datetime of the last meaningful change (the capture/write time). */
  timestamp?: string
  /** §5.1 materials a synthesis concept derives from (only on Synthesis snapshots). */
  sources?: OkfSourceEntry[]
  /** §5.2 what produced the content and when. */
  generated?: OkfTrustRecord
  /** §5.2 who confirmed the content and when. */
  verified?: OkfTrustRecord
}

/**
 * Render the OKF frontmatter block, closing-delimiter newline included, so
 * `serialize(fields) + body` is the exact file text. Keys are emitted in OKF
 * priority order: type, title, resource, timestamp. Values are JSON-quoted (valid
 * YAML double-quoted scalars), which keeps a value containing `---` or `#` from
 * ever forming a delimiter or comment line.
 */
export function serializeOkfFrontmatter(fields: OkfFrontmatter): string {
  const lines = ['---', `type: ${JSON.stringify(fields.type)}`]
  if (fields.title !== undefined) {
    lines.push(`title: ${JSON.stringify(fields.title)}`)
  }
  if (fields.resource !== undefined) {
    lines.push(`resource: ${JSON.stringify(fields.resource)}`)
  }
  if (fields.timestamp !== undefined) {
    lines.push(`timestamp: ${JSON.stringify(fields.timestamp)}`)
  }
  // Synthesis-only keys. JSON-encoded one-liners keep the module's invariant: no
  // emitted line can ever equal `---`, so `strip` stays byte-identical logic and
  // serialize/strip remain exact inverses for arbitrarily quoted values.
  if (fields.sources !== undefined) {
    lines.push(`sources: ${JSON.stringify(fields.sources)}`)
  }
  if (fields.generated !== undefined) {
    lines.push(`generated: ${JSON.stringify(fields.generated)}`)
  }
  if (fields.verified !== undefined) {
    lines.push(`verified: ${JSON.stringify(fields.verified)}`)
  }
  lines.push('---', '')
  return lines.join('\n')
}

/**
 * Remove the single leading frontmatter block (`---` … `---`) — the block this
 * module wrote — and return the body. Text that does not start with a complete
 * frontmatter block passes through byte-for-byte.
 */
export function stripOkfFrontmatter(text: string): string {
  if (!text.startsWith('---\n')) {
    return text
  }
  const closeStart = text.indexOf('\n---\n', 3)
  if (closeStart === -1) {
    return text
  }
  return text.slice(closeStart + 5)
}
