import { loggerService } from '@logger'
import { extractShortTerms, needsLikeFallback, toFtsLikePatterns, toFtsMatchQuery } from '@main/utils/trigramFtsQuery'

import { computeSearchTextId, computeUnitId, hashContentText, hashEmbeddingText } from './hashing'
import { hasAnyMaterial as indexHasAnyMaterial } from './indexMeta'
import type {
  KnowledgeIndexSearchInput,
  KnowledgeIndexSearchMatch,
  KnowledgeMaterialRef,
  KnowledgeSearchUnit,
  RebuildMaterialInput
} from './model'
import type {
  SqliteDriver,
  SqliteExecutor,
  SqliteReclaimOutcome,
  SqliteTransaction,
  SqlValue,
  VectorIndex
} from './types'
import { encodeVectorBlob } from './vectorBlob'

const logger = loggerService.withContext('KnowledgeIndexStore')

/** RRF constant (1-indexed rank), matching the legacy hybrid fusion. */
const RRF_K = 60

/** Max bound parameters per `listExistingEmbeddingHashes` query (SQLite's limit is ~999). */
const EMBEDDING_HASH_QUERY_BATCH = 500

/**
 * How long {@link KnowledgeIndexStore.deleteMaterials} may run consecutive
 * per-material transactions before handing the main-process event loop back to
 * the OS message pump (see the method doc for why). Tuned well under the
 * multi-second window that surfaces the macOS beachball, while large enough
 * that the yields add no measurable overhead to a small delete.
 */
const DELETE_YIELD_BUDGET_MS = 50

/**
 * Engine-neutral store over a per-base `index.sqlite`. Written once; the storage
 * engine is swapped by injecting a different {@link SqliteDriver} (better-sqlite3
 * + sqlite-vec today) — see knowledge-technical-design.md §5.6.
 *
 * Retrieval (BM25 + brute-force vector + RRF) applies no material-level filter
 * here; the knowledge_item-level filter (existence / lifecycle status) lives in
 * the caller (it reads the global app DB, not this per-base index).
 */
/** One stored duplicate-content group: materials sharing a `current_content_hash`. */
export interface KnowledgeDuplicateGroup {
  contentHash: string
  materials: KnowledgeMaterialRef[]
}

/**
 * Shared duplicate-content query — single source for the SQL, used by the store method
 * and by the health scan's read-only inspection path (KnowledgeVectorStoreService
 * .listDuplicateContentGroupsReadOnly), which calls it on a raw read-only driver.
 */
export function queryDuplicateContentGroups(executor: SqliteExecutor): KnowledgeDuplicateGroup[] {
  const result = executor.execute(
    `SELECT m.current_content_hash AS hash, m.material_id AS material_id, m.relative_path AS relative_path
       FROM material m
       WHERE m.current_content_hash IS NOT NULL
         AND m.current_content_hash IN (
               SELECT current_content_hash FROM material
                WHERE current_content_hash IS NOT NULL
                GROUP BY current_content_hash HAVING COUNT(*) > 1)
       ORDER BY m.material_id`
  )
  const groups = new Map<string, KnowledgeMaterialRef[]>()
  for (const row of result.rows) {
    const hash = row.hash as string
    const list = groups.get(hash) ?? []
    list.push({ materialId: row.material_id as string, relativePath: row.relative_path as string })
    groups.set(hash, list)
  }
  return [...groups.entries()].map(([contentHash, materials]) => ({ contentHash, materials }))
}

export class KnowledgeIndexStore {
  constructor(
    private readonly driver: SqliteDriver,
    private readonly vectorIndex: VectorIndex
  ) {}

  /**
   * Atomically replace everything indexed for `materialId`. Runs in one write
   * transaction so a crash or error can never leave old and new units mixed, and
   * an insert failure rolls back without destroying the prior index (§5.2).
   */
  rebuildMaterial(materialId: string, input: RebuildMaterialInput): void {
    const now = Date.now()
    const contentHash = hashContentText(input.content.text)

    // Derive each unit's stable id and its body text + embedding hash from the
    // content offsets, so `content.text.slice(start, end) === body text` holds.
    const units = input.units.map((unit) => {
      // slice() clamps out-of-range offsets silently, which would persist a lying
      // charEnd alongside a shorter body — fail loud at write time instead of in
      // whatever later reads the offsets (charStart bounds are covered by the
      // schema CHECKs inside this same transaction).
      if (unit.charEnd > input.content.text.length) {
        throw new Error(
          `Knowledge index unit ${unit.unitIndex} of material ${materialId} has charEnd ${unit.charEnd} beyond the content length ${input.content.text.length}`
        )
      }
      const bodyText = input.content.text.slice(unit.charStart, unit.charEnd)
      return {
        ...unit,
        bodyText,
        embeddingTextHash: hashEmbeddingText(bodyText),
        unitId: computeUnitId(materialId, contentHash, unit.unitType, unit.unitIndex, unit.charStart, unit.charEnd)
      }
    })

    this.driver.transaction((tx) => {
      // 0. Capture the material's prior content/embedding hashes before deleting its
      //    old units so step 8 can GC only hashes this rebuild could have orphaned,
      //    avoiding full-table anti-join scans on every re-indexed material.
      const priorRow = tx.execute(`SELECT current_content_hash FROM material WHERE material_id = ?`, [materialId])
        .rows[0]
      const priorContentHash = priorRow === undefined ? undefined : (priorRow.current_content_hash as string | null)
      const priorEmbeddingHashes: string[] = []
      const priorContentHashes = new Set<string>()
      if (priorRow !== undefined) {
        if (priorContentHash !== null && priorContentHash !== undefined) {
          priorContentHashes.add(priorContentHash)
        }
        const oldEmbeddingRows = tx.execute(
          `SELECT DISTINCT st.embedding_text_hash
           FROM search_unit su
           JOIN search_text st
             ON st.target_type = 'search_unit' AND st.target_id = su.unit_id
           WHERE su.material_id = ?`,
          [materialId]
        ).rows
        for (const row of oldEmbeddingRows) {
          priorEmbeddingHashes.push(row.embedding_text_hash as string)
        }
        const oldContentRows = tx.execute(`SELECT DISTINCT content_hash FROM search_unit WHERE material_id = ?`, [
          materialId
        ]).rows
        for (const row of oldContentRows) {
          priorContentHashes.add(row.content_hash as string)
        }
      }

      // 1. Content is immutable by hash — keep the existing row if present.
      tx.execute(`INSERT OR IGNORE INTO content (content_hash, text, created_at) VALUES (?, ?, ?)`, [
        contentHash,
        input.content.text,
        now
      ])

      // 2. Upsert the material (current_content_hash set in step 7).
      tx.execute(
        `INSERT INTO material (material_id, relative_path, created_at, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(material_id) DO UPDATE SET
           relative_path = excluded.relative_path,
           updated_at = excluded.updated_at`,
        [materialId, input.material.relativePath, now, now]
      )

      // 3. Drop the material's old units and their search_text. search_text has no
      //    FK to search_unit (its target_id is polymorphic), so it is deleted
      //    explicitly while search_unit still exists to resolve the targets; the
      //    FTS index is kept in sync by the search_text delete trigger.
      this.deleteMaterialSearchText(tx, materialId)
      tx.execute(`DELETE FROM search_unit WHERE material_id = ?`, [materialId])

      // 4 & 5. Insert new units and their body search_text (FTS synced by trigger).
      for (const unit of units) {
        tx.execute(
          `INSERT INTO search_unit
             (unit_id, material_id, content_hash, unit_type, unit_index, title, char_start, char_end, locator_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            unit.unitId,
            materialId,
            contentHash,
            unit.unitType,
            unit.unitIndex,
            // title and locator_json are reserved for the PR-C locator seam; no
            // producer populates them yet, so they are persisted as NULL.
            null,
            unit.charStart,
            unit.charEnd,
            null,
            now
          ]
        )
        tx.execute(
          `INSERT INTO search_text (search_text_id, target_type, target_id, kind, text, embedding_text_hash, created_at)
           VALUES (?, 'search_unit', ?, 'body', ?, ?, ?)`,
          [
            computeSearchTextId('search_unit', unit.unitId, 'body'),
            unit.unitId,
            unit.bodyText,
            unit.embeddingTextHash,
            now
          ]
        )
      }

      // 6. Insert missing embeddings; existing hashes are reused (decision A4).
      //    `embeddings` may be a lazy iterable (a streaming caller reads vectors in
      //    batches as this loop pulls them — see RebuildMaterialInput), so it is
      //    consumed exactly once, here inside the transaction; a throw mid-iteration
      //    rolls the whole rebuild back. usesEmbeddings: false means a BM25-only
      //    rebuild — this step would write whatever `embeddings` yields
      //    unconditionally (only the step 6b coverage check is gated on the flag),
      //    so a caller bug that sets both would silently write orphan vectors into
      //    an index nothing ever queries or GCs. Fail loud instead.
      for (const embedding of input.embeddings) {
        if (!input.usesEmbeddings) {
          throw new Error(
            `Knowledge index rebuild for material ${materialId} set usesEmbeddings: false but supplied embeddings`
          )
        }
        tx.execute(`INSERT OR IGNORE INTO embedding (embedding_text_hash, vector_blob, created_at) VALUES (?, ?, ?)`, [
          embedding.embeddingTextHash,
          encodeVectorBlob(embedding.vector),
          now
        ])
      }

      // 6b. Coverage check (vector bases only): every unit's re-derived embedding
      //     hash must resolve to a vector, or roll the rebuild back. This catches two
      //     failure modes:
      //     (a) the caller hashes its chunk text while this store hashes the re-sliced
      //         body, so an offset/hash mismatch would leave a unit silently absent
      //         from vector search; and
      //     (b) the listExistingEmbeddingHashes race — the caller reads existing hashes
      //         outside the base lock, so a concurrent GC (step 8 / deleteMaterials) can
      //         drop a hash it reported present before this rebuild writes, and the job
      //         then skips re-embedding it. Failing loud rolls back; the job's retry
      //         re-reads (the hash is now absent), re-embeds it, and converges.
      //     A BM25-only base stores no vectors, so the check does not apply.
      if (input.usesEmbeddings) {
        this.assertEmbeddingCoverage(tx, materialId, [...new Set(units.map((unit) => unit.embeddingTextHash))])
      }

      // 7. Mark the material's current content (failure/lifecycle state is the
      //    authority of knowledge_item, not this derived index).
      tx.execute(`UPDATE material SET current_content_hash = ?, updated_at = ? WHERE material_id = ?`, [
        contentHash,
        now,
        materialId
      ])

      // 8. Scoped GC: sweep only the prior embedding/content hashes that this rebuild
      //    dropped and no other row still references. First-time creates and idempotent
      //    rebuilds produce empty candidate sets and execute zero GC statements.
      if (priorRow !== undefined) {
        const newEmbeddingHashes = new Set(units.map((unit) => unit.embeddingTextHash))
        const candidateEmbeddingHashes = priorEmbeddingHashes.filter((hash) => !newEmbeddingHashes.has(hash))
        const candidateContentHashes = [...priorContentHashes].filter((hash) => hash !== contentHash)
        this.collectScopedIndexGarbage(tx, candidateEmbeddingHashes, candidateContentHashes)
      }
    })
  }

  /**
   * Delete many materials — each in its OWN short transaction — then sweep
   * orphaned `embedding` / `content` rows with a SINGLE {@link collectIndexGarbage}
   * pass in a final transaction.
   *
   * Removing each material row cascades to its `search_unit`; the units' body
   * `search_text` is deleted explicitly first (no FK), which also clears the FTS
   * index via the delete trigger.
   *
   * collectIndexGarbage runs two FULL-TABLE anti-join scans, so calling it once
   * per material (an old per-material delete+GC loop) made a bulk delete
   * O(materials × table): deleting a folder of N files scanned the whole
   * `embedding`/`content` table N times. With a large index (e.g. a folder of
   * PDFs chunked into tens of thousands of rows) that blocked the main-process
   * event loop for seconds — the folder-delete UI freeze. Deleting the rows up
   * front and GCing once makes it O(N + table).
   *
   * Batching the GC removes the super-linear cost, but the per-material row
   * deletes are still linear in chunks: each `search_text` delete fires the FTS
   * delete trigger, which the driver runs synchronously on the main process.
   * Tens of thousands of rows still sum to a multi-second block, and because
   * Electron drives the window from this same loop that block IS the macOS
   * beachball (the renderer thread never stalls). A driver transaction must run
   * fully synchronously (no event-loop yield inside `BEGIN`..`COMMIT` — see
   * {@link SqliteDriver.transaction}), so each material gets its own transaction
   * and the loop yields to the OS message pump BETWEEN them whenever it has run
   * for {@link DELETE_YIELD_BUDGET_MS}: the total work is unchanged, but no single
   * uninterrupted block is long enough to freeze the window.
   *
   * This is no longer one all-or-nothing batch — a failure partway leaves the
   * materials deleted so far committed. That is safe: every caller (subtreePurge.ts)
   * deletes vectors before the corresponding `knowledge_item` DB rows, so those rows
   * still exist after a partial failure and a retry re-discovers exactly the
   * materials still left (re-deleting an already-gone one is a harmless no-op).
   */
  async deleteMaterials(materialIds: string[]): Promise<void> {
    const uniqueMaterialIds = [...new Set(materialIds)]
    if (uniqueMaterialIds.length === 0) {
      return
    }
    // performance.now() is monotonic — a wall-clock step (NTP/manual) mid-batch
    // must not make the delta negative and silently disable the yields for the
    // rest of a large delete, reintroducing the freeze this loop prevents.
    let lastYieldAt = performance.now()
    for (const materialId of uniqueMaterialIds) {
      this.driver.transaction((tx) => {
        this.deleteMaterialSearchText(tx, materialId)
        tx.execute(`DELETE FROM material WHERE material_id = ?`, [materialId])
      })
      if (performance.now() - lastYieldAt >= DELETE_YIELD_BUDGET_MS) {
        await new Promise<void>((resolve) => setImmediate(resolve))
        lastYieldAt = performance.now()
      }
    }
    this.driver.transaction((tx) => {
      this.collectIndexGarbage(tx)
    })
  }

  /**
   * Sweep rows orphaned by a material delete/rebuild, inside the same write
   * transaction (so under the base mutation lock the callers already hold). Runs
   * after the material change, so the just-written rows are visible and never
   * collected:
   *  - `embedding`: no `search_text` references its hash (no FK points at it).
   *  - `content`: no `material.current_content_hash` (FK NO ACTION) and no
   *    `search_unit.content_hash` (FK CASCADE) reference it — both referrers are
   *    excluded, so the delete never violates either constraint.
   */
  private collectIndexGarbage(tx: SqliteTransaction): void {
    tx.execute(
      `DELETE FROM embedding
       WHERE NOT EXISTS (SELECT 1 FROM search_text st WHERE st.embedding_text_hash = embedding.embedding_text_hash)`
    )
    tx.execute(
      `DELETE FROM content
       WHERE NOT EXISTS (SELECT 1 FROM material m WHERE m.current_content_hash = content.content_hash)
         AND NOT EXISTS (SELECT 1 FROM search_unit su WHERE su.content_hash = content.content_hash)`
    )
  }

  /** Point-scoped GC for single-material rebuilds: checks only the hashes dropped by this material. */
  private collectScopedIndexGarbage(
    tx: SqliteTransaction,
    candidateEmbeddingHashes: string[],
    candidateContentHashes: string[]
  ): void {
    for (let i = 0; i < candidateEmbeddingHashes.length; i += EMBEDDING_HASH_QUERY_BATCH) {
      const batch = candidateEmbeddingHashes.slice(i, i + EMBEDDING_HASH_QUERY_BATCH)
      tx.execute(
        `DELETE FROM embedding
         WHERE embedding_text_hash IN (SELECT value FROM json_each(?))
           AND NOT EXISTS (SELECT 1 FROM search_text st WHERE st.embedding_text_hash = embedding.embedding_text_hash)`,
        [JSON.stringify(batch)]
      )
    }
    for (let i = 0; i < candidateContentHashes.length; i += EMBEDDING_HASH_QUERY_BATCH) {
      const batch = candidateContentHashes.slice(i, i + EMBEDDING_HASH_QUERY_BATCH)
      tx.execute(
        `DELETE FROM content
         WHERE content_hash IN (SELECT value FROM json_each(?))
           AND NOT EXISTS (SELECT 1 FROM material m WHERE m.current_content_hash = content.content_hash)
           AND NOT EXISTS (SELECT 1 FROM search_unit su WHERE su.content_hash = content.content_hash)`,
        [JSON.stringify(batch)]
      )
    }
  }

  /**
   * Of the given embedding-text hashes, return those already stored. Lets the
   * indexing job skip re-embedding unchanged chunks (decision A4): only the
   * missing hashes need the paid embedding API, since a stored vector is reused
   * for any unit whose body hashes to it.
   *
   * The job reads this outside the base mutation lock, then writes the rebuild
   * under it. {@link collectIndexGarbage} (run under that lock by rebuild/delete)
   * can drop a hash reported here as present, between this read and the rebuild
   * write. rebuildMaterial closes that race: {@link assertEmbeddingCoverage} rolls
   * the rebuild back if any new unit's hash lost its embedding, so the job retries,
   * re-reads (the hash is now absent) and re-embeds it. A stale "present" therefore
   * self-corrects rather than leaving a unit silently absent from vector search.
   */
  listExistingEmbeddingHashes(hashes: string[]): Set<string> {
    return this.selectExistingEmbeddingHashes(this.driver, hashes)
  }

  /** Read back a material's units (with body text), ordered by unit index. */
  listMaterialUnits(materialId: string): KnowledgeSearchUnit[] {
    const result = this.driver.execute(
      `SELECT su.unit_id, su.material_id, su.unit_type, su.unit_index, su.title, su.char_start, su.char_end, st.text AS body
       FROM search_unit su
       LEFT JOIN search_text st
         ON st.target_type = 'search_unit' AND st.target_id = su.unit_id AND st.kind = 'body'
       WHERE su.material_id = ?
       ORDER BY su.unit_index`,
      [materialId]
    )

    return result.rows.map(toSearchUnit)
  }

  /** Read back units (with body text) for multiple materials in batched queries, keyed by materialId. */
  listMaterialsUnits(materialIds: string[]): Map<string, KnowledgeSearchUnit[]> {
    const uniqueIds = [...new Set(materialIds)]
    const unitsByMaterial = new Map<string, KnowledgeSearchUnit[]>()
    if (uniqueIds.length === 0) {
      return unitsByMaterial
    }

    for (let i = 0; i < uniqueIds.length; i += EMBEDDING_HASH_QUERY_BATCH) {
      const batch = uniqueIds.slice(i, i + EMBEDDING_HASH_QUERY_BATCH)
      const result = this.driver.execute(
        `SELECT su.unit_id, su.material_id, su.unit_type, su.unit_index, su.title, su.char_start, su.char_end, st.text AS body
         FROM search_unit su
         LEFT JOIN search_text st
           ON st.target_type = 'search_unit' AND st.target_id = su.unit_id AND st.kind = 'body'
         WHERE su.material_id IN (SELECT value FROM json_each(?))
         ORDER BY su.material_id, su.unit_index`,
        [JSON.stringify(batch)]
      )

      for (const row of result.rows) {
        const unit = toSearchUnit(row)
        const existing = unitsByMaterial.get(unit.materialId)
        if (existing) {
          existing.push(unit)
        } else {
          unitsByMaterial.set(unit.materialId, [unit])
        }
      }
    }

    return unitsByMaterial
  }

  /**
   * Materials sharing an identical `content_hash` (exact duplicate bodies),
   * grouped per hash. Reads the persisted hash plus `material_content_idx` — a
   * SELECT, never a re-hash — and is base-scoped by construction (every base
   * owns its index DB). The health scan's duplicate arm.
   */
  listDuplicateContentGroups(): KnowledgeDuplicateGroup[] {
    return queryDuplicateContentGroups(this.driver)
  }

  /**
   * Resolve a Concept ID (a material's `relative_path`, OKF §2) to its material
   * row, or null when no material has that path. `relative_path` is UNIQUE per
   * index, so this is the lookup behind the deep-read tools — they re-validate
   * the resolved material against the visible knowledge_item before reading.
   */
  getMaterialByRelativePath(relativePath: string): KnowledgeMaterialRef | null {
    const result = this.driver.execute(`SELECT material_id, relative_path FROM material WHERE relative_path = ?`, [
      relativePath
    ])
    const row = result.rows[0]
    if (!row) {
      return null
    }
    return {
      materialId: row.material_id as string,
      relativePath: row.relative_path as string
    }
  }

  /**
   * Read back a material's full indexed text — the immutable `content.text` its
   * `current_content_hash` points at — or null when the material is unknown or
   * has no current content yet (mid-index). This is the verbatim text the units
   * were sliced from, so `text.slice(unit.charStart, unit.charEnd) === unit.text`
   * holds (the same invariant rebuildMaterial enforces at write time).
   */
  readMaterialContent(materialId: string): string | null {
    const result = this.driver.execute(
      `SELECT c.text AS text
         FROM material m
         JOIN content c ON c.content_hash = m.current_content_hash
        WHERE m.material_id = ?`,
      [materialId]
    )
    const row = result.rows[0]
    if (!row || row.text == null) {
      return null
    }
    return row.text as string
  }

  /**
   * Retrieve units for a query. 'vector' and 'bm25' return their single ranked
   * list; 'hybrid' fuses both with Reciprocal Rank Fusion (rank-based, so the
   * incompatible cosine/BM25 score ranges don't need normalizing). The body
   * text of a unit is the search source for both lanes
   * (knowledge-technical-design.md §6).
   */
  search(input: KnowledgeIndexSearchInput): KnowledgeIndexSearchMatch[] {
    if (input.mode === 'bm25') {
      return this.bm25Search(input.queryText, input.topK)
    }
    if (input.mode === 'vector') {
      return this.vectorSearch(this.requireQueryEmbedding(input), input.topK)
    }

    const alpha = input.alpha ?? 0.5
    const prefetch = input.topK * 5
    // Both lanes are synchronous SQL over the same connection — sequential, not
    // Promise.all: the driver has no true concurrency to parallelize.
    const vector = this.vectorSearch(this.requireQueryEmbedding(input), prefetch)
    const bm25 = this.bm25Search(input.queryText, prefetch)
    return fuseWithRrf(vector, bm25, alpha, input.topK)
  }

  /**
   * Return space a large delete freed back to the OS (see {@link SqliteDriver.reclaim}).
   * Best-effort; only VACUUMs when the freelist crossed the driver's size threshold.
   *
   * Passes the external-content FTS 'optimize' as a pre-VACUUM step. A delete only
   * TOMBSTONES its trigram entries (via the search_text delete trigger); the segment
   * blobs linger as live rows in the `search_text_fts_data` shadow table, which VACUUM
   * cannot reclaim on its own (they are not free pages). 'optimize' merges and drops
   * them so the VACUUM hands their pages back to the OS. The driver gates it behind the
   * freelist threshold (runs only when a VACUUM will), so a small delete never pays the
   * whole-index segment merge — and the FTS table name lives here, with the schema, not
   * in the engine-neutral driver.
   */
  reclaimSpace(): SqliteReclaimOutcome {
    return this.driver.reclaim([`INSERT INTO search_text_fts(search_text_fts) VALUES('optimize')`])
  }

  close(): void {
    this.driver.close()
  }

  /** Whether the backing driver has been closed (see {@link SqliteDriver.isClosed}). */
  isClosed(): boolean {
    return this.driver.isClosed()
  }

  /**
   * Whether the index holds at least one material row. Synchronous (delegates to
   * the {@link indexHasAnyMaterial} probe) so the store-open diagnostic can run
   * inside the fully-synchronous open path without breaking its single-flight
   * guarantee (see KnowledgeVectorStoreService).
   */
  hasAnyMaterial(): boolean {
    return indexHasAnyMaterial(this.driver)
  }

  /**
   * Row counts across the index's tables plus the number of `search_text` rows
   * whose embedding-text hash has no stored embedding (a unit silently absent from
   * vector search). Used by the v1→v2 vector migrator's post-build validation.
   */
  describeIndexCounts(): { materials: number; units: number; embeddings: number; unitsMissingEmbedding: number } {
    return {
      materials: this.tableCount('material'),
      units: this.tableCount('search_unit'),
      embeddings: this.tableCount('embedding'),
      unitsMissingEmbedding: this.countUnitsMissingEmbedding()
    }
  }

  /**
   * Fold the WAL back into the main db file (TRUNCATE) so the committed pages are
   * durable in `index.sqlite` itself and the next opener sees a self-contained
   * store. Used by the vector migrator before closing a freshly built store.
   */
  checkpoint(): void {
    this.driver.execute('PRAGMA wal_checkpoint(TRUNCATE)')
  }

  private tableCount(table: string): number {
    const result = this.driver.execute(`SELECT count(*) AS count FROM ${table}`)
    return Number(result.rows[0]?.count ?? 0)
  }

  private countUnitsMissingEmbedding(): number {
    const result = this.driver.execute(
      `SELECT count(*) AS count FROM search_text st
       LEFT JOIN embedding e ON e.embedding_text_hash = st.embedding_text_hash
       WHERE e.embedding_text_hash IS NULL`
    )
    return Number(result.rows[0]?.count ?? 0)
  }

  private requireQueryEmbedding(input: KnowledgeIndexSearchInput): number[] {
    if (!input.queryEmbedding?.length) {
      throw new Error(`A query embedding is required for '${input.mode}' search`)
    }
    return input.queryEmbedding
  }

  /** Brute-force cosine scan over the plain-BLOB embedding column (no ANN index). */
  private vectorSearch(queryEmbedding: number[], topK: number): KnowledgeIndexSearchMatch[] {
    // Rank live embeddings in a CTE before joining search_text/search_unit so SQLite sorts
    // only (embedding_text_hash, dist) and fetches body text only for the top-K hits.
    // The indexed EXISTS excludes embeddings transiently orphaned during deleteMaterials yields.
    const result = this.driver.execute(
      `WITH top_embeddings AS (
         SELECT e.embedding_text_hash,
                ${this.vectorIndex.buildDistanceExpression('e.vector_blob')} AS dist
         FROM embedding e
         WHERE dist IS NOT NULL
           AND EXISTS (
             SELECT 1
             FROM search_text st
             JOIN search_unit su ON su.unit_id = st.target_id
             WHERE st.embedding_text_hash = e.embedding_text_hash
               AND st.target_type = 'search_unit'
               AND st.kind = 'body'
           )
         ORDER BY dist
         LIMIT ?
       )
       SELECT su.unit_id, su.material_id, su.unit_index, st.text AS body,
              te.dist AS dist
       FROM top_embeddings te
       JOIN search_text st
         ON st.embedding_text_hash = te.embedding_text_hash AND st.target_type = 'search_unit' AND st.kind = 'body'
       JOIN search_unit su ON su.unit_id = st.target_id
       ORDER BY te.dist
       LIMIT ?`,
      [this.vectorIndex.bindQueryVector(queryEmbedding), topK, topK]
    )
    return result.rows.map((row) => toMatch(row, 1 - Number(row.dist)))
  }

  private bm25Search(queryText: string, topK: number): KnowledgeIndexSearchMatch[] {
    // A query whose every term is too short to trigram (notably a bare 1–2 char CJK
    // word) can never MATCH, so scan with LIKE instead. A query with at least one
    // indexable term takes the ranked MATCH path below.
    if (needsLikeFallback(queryText)) {
      const tokens = extractShortTerms(queryText)
      logger.debug('BM25 LIKE fallback search', { tokens })
      return this.bm25LikeSearch(tokens, topK)
    }
    const matchQuery = toFtsMatchQuery(queryText)
    if (!matchQuery) {
      return []
    }
    // Short terms (2-char CJK words, "Go") produce no trigram, but they are often
    // the query's content words — AND each as a LIKE substring filter so 「公司
    // 年假 政策 PDF」 does not degrade to a bare MATCH "PDF". Preferred, not
    // required: a filler short term absent from the target chunk ('to' against a
    // chunk containing 'timeout' but no literal 'to') would zero out the whole
    // query, so when the filters eliminate every candidate they are relaxed.
    const shortTerms = extractShortTerms(queryText)
    logger.debug('BM25 MATCH search', { matchQuery, shortTerms })
    const matches = this.bm25MatchSearch(matchQuery, shortTerms, topK)
    if (matches.length > 0 || shortTerms.length === 0) {
      return matches
    }
    logger.debug('BM25 short-term filters eliminated every candidate; relaxing them', { shortTerms })
    return this.bm25MatchSearch(matchQuery, [], topK)
  }

  private bm25MatchSearch(matchQuery: string, shortTerms: string[], topK: number): KnowledgeIndexSearchMatch[] {
    const shortTermPatterns = shortTerms.map(toFtsLikePatterns)
    const shortTermFilters = shortTermPatterns.map((patterns) => `AND ${bodyLikeAny(patterns)}`).join(' ')
    const result = this.driver.execute(
      `SELECT su.unit_id, su.material_id, su.unit_index, st.text AS body, bm25(search_text_fts) AS score
       FROM search_text_fts
       JOIN search_text st
         ON st.fts_rowid = search_text_fts.rowid AND st.target_type = 'search_unit' AND st.kind = 'body'
       JOIN search_unit su ON su.unit_id = st.target_id
       WHERE search_text_fts MATCH ?
         ${shortTermFilters}
       ORDER BY score
       LIMIT ?`,
      [matchQuery, ...shortTermPatterns.flat(), topK]
    )
    // bm25() is lower-is-better; negate so the returned score is higher-is-better.
    return result.rows.map((row) => toMatch(row, -Number(row.score)))
  }

  /**
   * Substring fallback for queries the trigram FTS can't index (decision A3).
   * ANDs a `LIKE '%token%'` per token over the same body text. There is no bm25
   * relevance here, so rank by ascending body length — a denser match (a shorter
   * unit fully about the term) ranks first — and expose it as a higher-is-better
   * score so it fuses sanely with the vector lane in hybrid mode.
   */
  private bm25LikeSearch(tokens: string[], topK: number): KnowledgeIndexSearchMatch[] {
    if (tokens.length === 0) {
      return []
    }
    const tokenPatterns = tokens.map(toFtsLikePatterns)
    const likeClauses = tokenPatterns.map(bodyLikeAny).join(' AND ')
    const args: SqlValue[] = [...tokenPatterns.flat(), topK]
    const result = this.driver.execute(
      `SELECT su.unit_id, su.material_id, su.unit_index, st.text AS body, length(st.text) AS len
       FROM search_text st
       JOIN search_unit su ON su.unit_id = st.target_id
       WHERE st.target_type = 'search_unit' AND st.kind = 'body'
         AND ${likeClauses}
       ORDER BY len ASC
       LIMIT ?`,
      args
    )
    return result.rows.map((row) => toMatch(row, -Number(row.len)))
  }

  /** Of the given embedding-text hashes, return those already stored via a single cached json_each statement. */
  private selectExistingEmbeddingHashes(executor: SqliteExecutor, hashes: string[]): Set<string> {
    const existing = new Set<string>()
    for (let i = 0; i < hashes.length; i += EMBEDDING_HASH_QUERY_BATCH) {
      const batch = hashes.slice(i, i + EMBEDDING_HASH_QUERY_BATCH)
      const result = executor.execute(
        `SELECT embedding_text_hash FROM embedding WHERE embedding_text_hash IN (SELECT value FROM json_each(?))`,
        [JSON.stringify(batch)]
      )
      for (const row of result.rows) {
        existing.add(row.embedding_text_hash as string)
      }
    }
    return existing
  }

  /** Throw (rolling back the surrounding rebuild) if any unit hash has no embedding row. */
  private assertEmbeddingCoverage(tx: SqliteTransaction, materialId: string, hashes: string[]): void {
    const present = this.selectExistingEmbeddingHashes(tx, hashes)
    const missing = new Set(hashes.filter((hash) => !present.has(hash)))
    if (missing.size > 0) {
      throw new Error(
        `Knowledge index rebuild for material ${materialId} left ${missing.size} unit embedding hash(es) without a vector (first: ${[...missing][0]})`
      )
    }
  }

  private deleteMaterialSearchText(tx: SqliteTransaction, materialId: string): void {
    tx.execute(
      `DELETE FROM search_text
       WHERE target_type = 'search_unit'
         AND target_id IN (SELECT unit_id FROM search_unit WHERE material_id = ?)`,
      [materialId]
    )
  }
}

/** SQL condition: the unit body contains any one of the LIKE patterns, each bound as a parameter. */
function bodyLikeAny(patterns: string[]): string {
  return `(${patterns.map(() => `st.text LIKE ? ESCAPE '\\'`).join(' OR ')})`
}

/** Shape a single unit row from listMaterialUnits/listMaterialsUnits, failing loud on missing body text. */
function toSearchUnit(row: Record<string, SqlValue>): KnowledgeSearchUnit {
  if (row.body == null) {
    throw new Error(`Knowledge index store is missing the body text for unit ${row.unit_id as string}`)
  }
  return {
    unitId: row.unit_id as string,
    materialId: row.material_id as string,
    unitType: row.unit_type as KnowledgeSearchUnit['unitType'],
    unitIndex: Number(row.unit_index),
    title: (row.title as string | null) ?? null,
    charStart: Number(row.char_start),
    charEnd: Number(row.char_end),
    text: row.body as string
  }
}

/** Shape a single result row (shared by both lanes) with a precomputed score. */
function toMatch(row: Record<string, SqlValue>, score: number): KnowledgeIndexSearchMatch {
  // Every lane selects `st.text AS body` through an INNER JOIN on a NOT NULL
  // column, so a missing body is store corruption — fail loudly like
  // listMaterialUnits does instead of fabricating an empty result.
  if (row.body == null) {
    throw new Error(`Knowledge index store is missing the body text for unit ${row.unit_id as string}`)
  }
  return {
    unitId: row.unit_id as string,
    materialId: row.material_id as string,
    unitIndex: Number(row.unit_index),
    text: row.body as string,
    score
  }
}

/**
 * Reciprocal Rank Fusion of the two ranked lanes. Each lane contributes
 * `weight / (RRF_K + rank)` (1-indexed rank, weighted by `alpha` for vector and
 * `1 - alpha` for BM25); a unit's combined score is the sum over the lanes it
 * appears in. Rank-based fusion sidesteps the incompatible cosine/BM25 score
 * scales. Returns the top-`topK` units, score descending.
 */
function fuseWithRrf(
  vector: KnowledgeIndexSearchMatch[],
  bm25: KnowledgeIndexSearchMatch[],
  alpha: number,
  topK: number
): KnowledgeIndexSearchMatch[] {
  const fused = new Map<string, KnowledgeIndexSearchMatch>()

  const accumulate = (matches: KnowledgeIndexSearchMatch[], weight: number) => {
    matches.forEach((match, index) => {
      const contribution = weight / (RRF_K + index + 1)
      const existing = fused.get(match.unitId)
      if (existing) {
        existing.score += contribution
      } else {
        fused.set(match.unitId, { ...match, score: contribution })
      }
    })
  }

  accumulate(vector, alpha)
  accumulate(bm25, 1 - alpha)

  return [...fused.values()].sort((a, b) => b.score - a.score).slice(0, topK)
}
