/**
 * Knowledge base search / list core — runtime-agnostic.
 *
 * Single source of truth shared by the AI-SDK builtin tools (`kb_search` /
 * `kb_list`) and the Claude Code in-process MCP bridge. `allowedIds` scopes
 * which bases are reachable: in the AI-SDK path it is the scope resolved by
 * `resolveKnowledgeBaseScope` (the assistant's own bound bases are a ceiling the
 * composer's per-turn selection may narrow but never widen; with no binding that
 * selection defines the scope alone). The Claude Code path applies the same rule
 * to Agent bindings and per-turn selection, and hides/rejects the kb_* tools when
 * the effective scope is empty.
 * At this shared core boundary, an empty array still means "no scope" (all user bases).
 *
 * `searchKnowledge` never throws: an infrastructure failure (every targeted
 * base errored) returns `{ error }` so it is distinguishable from "ran fine,
 * found nothing" (`[]`) — mirroring the web core.
 *
 * Cancellation: `KnowledgeService` exposes no `AbortSignal` plumbing, so these
 * functions intentionally take no signal (unlike the web core, whose
 * `WebSearchService` honours one). Add one here only once the service does.
 */

import PQueue from 'p-queue'
import * as z from 'zod'

import { application } from '@application'
import { loggerService } from '@logger'
import { citeId, newCitePrefix } from '@main/ai/utils/citationIds'
import type {
  KbGrepOutput,
  KbListInput,
  KbListOutput,
  KbListOutputItem,
  KbManageAddItem,
  KbManageOutput,
  KbManageSynthesisSource,
  KbReadInput,
  KbReadOutput,
  KbSearchOutput,
  KbTreeOutput
} from '@shared/ai/builtinTools'
import { KB_LIST_DEFAULT_LIMIT, KB_SEARCH_NO_MATCHES_PREFIX } from '@shared/ai/builtinTools'
import { ErrorCode, isDataApiError } from '@shared/data/api/errors'
import type {
  KnowledgeAddItemInput,
  KnowledgeBase,
  KnowledgeItem,
  KnowledgeSearchResult,
  KnowledgeSynthesisMeta,
  KnowledgeSynthesisSource
} from '@shared/data/types/knowledge'
import { KnowledgeAddItemInputSchema, KnowledgeRelativePathSchema } from '@shared/data/types/knowledge'
import { resolvePosixRelativeSegments } from '@shared/utils/file'
import { clampSurrogateBoundary } from '@shared/utils/text'

const logger = loggerService.withContext('KnowledgeLookup')

const SAMPLE_LIMIT = 8
const NOTE_SNIPPET_MAX_CHARS = 80
/**
 * Max concurrent `listRootItems` reads behind one bounded kb_list page. Eight in-flight keeps the
 * agent loop responsive without overwhelming the knowledge service. (listRootItems is a pure
 * Drizzle/SQLite read — no vector store.)
 */
const KB_LIST_ROOT_ITEMS_CONCURRENCY = 8

/**
 * `DataApiError.details.resource` value KnowledgeBaseService.getById stamps on a missing-base
 * NOT_FOUND. The deep-read tools use it to tell "the base is gone" apart from "the conceptId is bad"
 * so they can steer to kb_list instead of always blaming the conceptId (see {@link conceptLookupError}).
 */
const KNOWLEDGE_BASE_NOT_FOUND_RESOURCE = 'KnowledgeBase'

/**
 * NOT_FOUND resource thrown by resolveConcept when a visible, completed document has no content row
 * (an invariant violation / reindex TOCTOU race) — distinct from a bad conceptId so the steer can be
 * "retry shortly" rather than "verify the conceptId". Mirrors the literal thrown in KnowledgeService.
 */
const KNOWLEDGE_CONCEPT_CONTENT_NOT_FOUND_RESOURCE = 'Knowledge concept content'

export const KNOWLEDGE_SEARCH_TITLE = 'Search knowledge bases'
export const KNOWLEDGE_SEARCH_DESCRIPTION = `Search the user's documents, notes, and clippings. Pass known baseIds, else kb_list first; cite with [cite:id].`

export const KNOWLEDGE_LIST_TITLE = 'Browse knowledge bases'
export const KNOWLEDGE_LIST_DESCRIPTION = `List knowledge bases or outline one with baseId. Metadata only; use kb_search or kb_read for content.`

export const KNOWLEDGE_READ_TITLE = 'Read knowledge base documents'
export const KNOWLEDGE_READ_DESCRIPTION = `Read one document by baseId and conceptId, or grep it with pattern. Cite with [cite:id].`

export const KNOWLEDGE_MANAGE_TITLE = 'Manage knowledge bases'
export const KNOWLEDGE_MANAGE_DESCRIPTION = `Add, delete, or re-index knowledge documents, or create a knowledge base (action="create"). Destructive; get conceptIds first and confirm the user's request.`

/**
 * A failed search must be distinguishable from "ran fine, found nothing": both
 * would otherwise be `[]`. Success returns the results array (matching
 * `kbSearchOutputSchema`); an all-bases-failed infrastructure error returns `{ error }`.
 */
export const knowledgeLookupErrorSchema = z.object({ error: z.string() })
export type KnowledgeLookupError = z.infer<typeof knowledgeLookupErrorSchema>
export type KnowledgeSearchResultOrError = KbSearchOutput | KnowledgeLookupError
// kb_list has two output modes (list of bases / one base's outline tree), kb_read has two (document
// text / grep matches). The merged result types below union both modes; the per-mode subtypes
// (KnowledgeTreeResultOrError / KnowledgeGrepResultOrError) keep the underlying core fns precise.
export type KnowledgeListResultOrError = KbListOutput | KbTreeOutput | KnowledgeLookupError
export type KnowledgeReadResultOrError = KbReadOutput | KbGrepOutput | KnowledgeLookupError
type KnowledgeGrepResultOrError = KbGrepOutput | KnowledgeLookupError
type KnowledgeTreeResultOrError = KbTreeOutput | KnowledgeLookupError
export type KnowledgeManageResultOrError = KbManageOutput | KnowledgeLookupError

/**
 * At least one targeted base failed and no matches were returned. Steer the model to report
 * the incomplete lookup to the user.
 */
export const KNOWLEDGE_LOOKUP_ERROR_NOTE =
  'Knowledge base search failed (the embedding provider or vector store errored); tell the user instead of retrying.'

/** kb_list infra failure (e.g. `KnowledgeService.listBasesForDiscovery()` threw) — a fixed note, not a raw error string. */
export const KNOWLEDGE_LIST_ERROR_NOTE =
  'Listing the knowledge bases failed (a knowledge-service error); tell the user instead of retrying.'

/**
 * A stored tool result that matches none of the shapes below (an output written by an older build, a
 * trimmed/rendered envelope, a non-object). The `toModelOutput` formatters re-run over EVERY tool
 * part of the conversation on every turn (`convertToModelMessages`), so one unreadable part must
 * degrade to this note — throwing breaks every later turn of that conversation, not just the part.
 */
export const KNOWLEDGE_UNREADABLE_OUTPUT_NOTE =
  'This knowledge base tool result could not be read back from the conversation history. Ignore it — call kb_list to re-check the current knowledge bases before acting on it.'

/** Narrow to the object shapes the formatters below discriminate on; anything else is unreadable. */
function isObjectOutput<T>(output: T): output is T & object {
  return typeof output === 'object' && output !== null && !Array.isArray(output)
}

export function isKnowledgeLookupError(output: KnowledgeSearchResultOrError): output is KnowledgeLookupError {
  // kb_search success is always the results array; the error object is the only non-array shape.
  // kb_list has two object success shapes, so it uses explicit property discriminants instead.
  return !Array.isArray(output)
}

/**
 * kb_read (read and grep modes) returns a single object on success (NOT an array),
 * so the array check above can't tell success from error — the `error` key is the
 * discriminant instead (a success object never carries one).
 */
function isConceptLookupError(output: object): output is KnowledgeLookupError {
  return 'error' in output
}

export async function searchKnowledge(
  query: string,
  baseIds: string[],
  allowedIds: readonly string[]
): Promise<KnowledgeSearchResultOrError> {
  const targetIds = allowedIds.length > 0 ? baseIds.filter((id) => allowedIds.includes(id)) : baseIds

  // Warn about dropped baseIds BEFORE the empty-target early return, so the all-dropped case (the
  // most confusing one — the model picked only out-of-scope bases) is logged rather than silent.
  if (allowedIds.length > 0 && targetIds.length < baseIds.length) {
    const rejected = baseIds.filter((id) => !allowedIds.includes(id))
    logger.warn('Dropped baseIds outside the assistant scope', { rejected, allowedIds })
  }

  if (targetIds.length === 0) return []

  const knowledgeService = application.get('KnowledgeService')
  const perBase = await Promise.all(
    targetIds.map(async (baseId) => {
      try {
        const results = await knowledgeService.search(baseId, query)
        // Tag each hit with the base it came from: the flatMap below loses the closure, and
        // `conceptId` alone is only unique within one base.
        return { ok: true as const, results: results.map((result) => ({ result, baseId })) }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        logger.warn('KnowledgeService.search failed', { baseId, query, error: message })
        return { ok: false as const, error: message }
      }
    })
  )

  const merged = perBase.flatMap((r) => (r.ok ? r.results : []))
  if (merged.length === 0) {
    const failure = perBase.find((r) => !r.ok)
    return failure ? { error: failure.error } : []
  }

  const dedupedByContent = new Map<string, { result: KnowledgeSearchResult; baseId: string }>()
  for (const hit of merged) {
    const existing = dedupedByContent.get(hit.result.pageContent)
    if (!existing || hit.result.score > existing.result.score) {
      dedupedByContent.set(hit.result.pageContent, hit)
    }
  }
  const sorted = [...dedupedByContent.values()].sort((a, b) => b.result.score - a.result.score)

  const prefix = newCitePrefix()
  return sorted.map(({ result, baseId }, index) => ({
    id: citeId(prefix, index),
    // Provenance so the model can follow a hit with kb_read. baseId pairs with
    // conceptId to identify the document (conceptId is base-relative). conceptId
    // is absent only for a not-yet-indexed snapshot (no relativePath); title is
    // always set. type is the item kind (file / url / note); `?.` keeps the map
    // resilient to a result without metadata (none in production).
    baseId,
    conceptId: result.conceptId,
    title: result.title,
    type: result.metadata?.itemType,
    content: result.pageContent,
    // Clamp to the schema's [0, 1] range. This is the ONLY enforcement of that contract: ai@6.0.143
    // does not validate a tool's `outputSchema` on the execute path, and the MCP bridge doesn't either.
    score: Math.max(0, Math.min(1, result.score))
  }))
}

export function knowledgeSearchModelOutput(
  output: KnowledgeSearchResultOrError
): { type: 'text'; value: string } | { type: 'json'; value: KbSearchOutput } {
  if (isKnowledgeLookupError(output)) {
    return { type: 'text', value: KNOWLEDGE_LOOKUP_ERROR_NOTE }
  }
  if (output.length === 0) {
    return {
      type: 'text',
      value:
        `${KB_SEARCH_NO_MATCHES_PREFIX} If you are not sure which bases to search, call kb_list first to inspect available bases and their sample sources, then retry kb_search with refined baseIds or query. ` +
        'Try restating the core claim in domain-neutral terms without domain-specific nouns, since embedding recall clusters by topic domain. ' +
        'You can also try alternate access paths such as concept names, author names, or synonyms rather than one keyword set.'
    }
  }
  return { type: 'json', value: output }
}

/**
 * Read a document's text by Concept ID. Like {@link searchKnowledge} this never
 * throws: a base outside the assistant scope, an unknown Concept ID, or a service
 * error all return `{ error }` with a message the model can act on (re-check the
 * id, or stop). `allowedIds` scopes which bases are reachable (empty = all).
 */
async function readConcept(
  baseId: string,
  conceptId: string,
  range: { charStart?: number; charEnd?: number },
  allowedIds: readonly string[]
): Promise<KnowledgeReadResultOrError> {
  if (allowedIds.length > 0 && !allowedIds.includes(baseId)) {
    logger.warn('kb_read targeted a base outside the assistant scope', { baseId, allowedIds })
    return { error: `Knowledge base "${baseId}" is not available to this assistant.` }
  }
  try {
    const result = await application.get('KnowledgeService').readConcept(baseId, conceptId, range)
    return {
      // One slice, one source — index 0 yields the call's only cite id.
      id: citeId(newCitePrefix(), 0),
      // Pairs with the base-relative conceptId to identify the document globally.
      baseId,
      conceptId: result.conceptId,
      title: result.title,
      type: result.itemType,
      totalChars: result.totalChars,
      charStart: result.charStart,
      charEnd: result.charEnd,
      content: result.content,
      truncated: result.truncated
    }
  } catch (error) {
    return conceptLookupError(error, baseId, conceptId, 'read')
  }
}

export function knowledgeReadModelOutput(
  output: KnowledgeReadResultOrError
): { type: 'text'; value: string } | { type: 'json'; value: KbReadOutput | KbGrepOutput } {
  if (!isObjectOutput(output)) {
    logger.warn('kb_read output is not an object; rendering the unreadable-output note', { received: typeof output })
    return { type: 'text', value: KNOWLEDGE_UNREADABLE_OUTPUT_NOTE }
  }
  if (isConceptLookupError(output)) {
    return { type: 'text', value: output.error }
  }
  // Grep mode (called with a `pattern`) returns `matches`; a zero-match result is a steer, not data.
  if ('matches' in output) {
    if (output.totalMatches === 0) {
      return {
        type: 'text',
        value: `No matches for that pattern in "${output.conceptId}". Try a broader pattern, or omit \`pattern\` to read the document directly.`
      }
    }
    return { type: 'json', value: output }
  }
  return { type: 'json', value: output }
}

/**
 * Grep a document's text for a regular expression by Concept ID. Never throws —
 * scope/not-found/invalid-pattern/service errors all return `{ error }`. An
 * invalid pattern surfaces the regex error so the model can fix it.
 */
async function grepConcept(
  baseId: string,
  conceptId: string,
  options: { pattern: string; ignoreCase?: boolean; maxMatches?: number },
  allowedIds: readonly string[]
): Promise<KnowledgeGrepResultOrError> {
  if (allowedIds.length > 0 && !allowedIds.includes(baseId)) {
    logger.warn('kb_read (grep mode) targeted a base outside the assistant scope', { baseId, allowedIds })
    return { error: `Knowledge base "${baseId}" is not available to this assistant.` }
  }
  try {
    const result = await application.get('KnowledgeService').grepConcept(baseId, conceptId, options)
    return {
      // Every match is in this one document, so the call yields a single cite id.
      id: citeId(newCitePrefix(), 0),
      // Pairs with the base-relative conceptId to identify the document globally.
      baseId,
      conceptId: result.conceptId,
      title: result.title,
      type: result.itemType,
      totalMatches: result.totalMatches,
      matches: result.matches
    }
  } catch (error) {
    return conceptLookupError(error, baseId, conceptId, 'grep')
  }
}

/**
 * kb_read dispatch: read the document text, or — when a `pattern` is supplied — grep within it.
 * One tool with two modes (see KNOWLEDGE_READ_DESCRIPTION); both cores above share the `{ error }`
 * contract, so this only routes by the presence of `pattern`. (`!= null` also covers undefined.)
 */
export async function readOrGrepConcept(
  input: KbReadInput,
  allowedIds: readonly string[]
): Promise<KnowledgeReadResultOrError> {
  if (input.pattern != null) {
    return grepConcept(
      input.baseId,
      input.conceptId,
      { pattern: input.pattern, ignoreCase: input.ignoreCase, maxMatches: input.maxMatches },
      allowedIds
    )
  }
  return readConcept(input.baseId, input.conceptId, { charStart: input.charStart, charEnd: input.charEnd }, allowedIds)
}

/**
 * Map a thrown KnowledgeService error to the `{ error }` shape. A NOT_FOUND (bad
 * Concept ID / not visible in this base) becomes a steer to re-check the id —
 * the model can recover by picking another kb_search hit, so it is not logged as
 * a failure. Anything else (invalid regex, infra) surfaces its own message.
 */
function conceptLookupError(
  error: unknown,
  baseId: string,
  conceptId: string,
  verb: 'read' | 'grep'
): KnowledgeLookupError {
  if (isDataApiError(error) && error.code === ErrorCode.NOT_FOUND) {
    // resolveConcept checks the base (assertBaseCanRunRuntimeOperation) before the concept lookup, so
    // a NOT_FOUND can mean the base itself is gone. Steer that to kb_list — matching kb_manage
    // — rather than blaming the conceptId for a base the model picked from a stale/hallucinated id.
    // (`'resource' in` narrows the distributed details union: `error.code` does not re-parameterize the
    // DataApiError generic, so `details` here is the union of all per-code shapes.)
    if (error.details && 'resource' in error.details && error.details.resource === KNOWLEDGE_BASE_NOT_FOUND_RESOURCE) {
      return { error: `Knowledge base "${baseId}" not found. Call kb_list to see the available bases.` }
    }
    // The conceptId resolved to a real, visible document whose content is momentarily missing (being
    // re-indexed). Verifying the id won't help — steer the model to retry rather than re-pick.
    if (
      error.details &&
      'resource' in error.details &&
      error.details.resource === KNOWLEDGE_CONCEPT_CONTENT_NOT_FOUND_RESOURCE
    ) {
      return {
        error:
          `Document "${conceptId}" in knowledge base "${baseId}" has no readable content right now ` +
          '(it may be re-indexing). Retry shortly; the conceptId itself is valid.'
      }
    }
    return {
      error:
        `No document with conceptId "${conceptId}" in knowledge base "${baseId}". ` +
        'Verify the conceptId against a kb_search result (its conceptId field) and the baseId.'
    }
  }
  const message = error instanceof Error ? error.message : String(error)
  logger.warn(`KnowledgeService.${verb}Concept failed`, { baseId, conceptId, error: message })
  return { error: message }
}

/**
 * Outline a base's organization tree by Concept ID-addressable nodes. Never
 * throws: an out-of-scope base or a service error returns `{ error }`; a missing
 * base maps to a clear "not found" message. `allowedIds` scopes reachable bases.
 */
function readTree(
  baseId: string,
  options: { maxDepth?: number },
  allowedIds: readonly string[]
): KnowledgeTreeResultOrError {
  if (allowedIds.length > 0 && !allowedIds.includes(baseId)) {
    logger.warn('kb_list (outline mode) targeted a base outside the assistant scope', { baseId, allowedIds })
    return { error: `Knowledge base "${baseId}" is not available to this assistant.` }
  }
  try {
    const tree = application.get('KnowledgeService').getOrganizationTree(baseId, options)
    return {
      baseId: tree.baseId,
      totalItems: tree.totalItems,
      truncated: tree.truncated,
      nodes: tree.nodes.map((node) => ({
        depth: node.depth,
        title: node.title,
        type: node.itemType,
        itemId: node.itemId,
        status: node.status,
        conceptId: node.conceptId
      }))
    }
  } catch (error) {
    if (isDataApiError(error) && error.code === ErrorCode.NOT_FOUND) {
      return { error: `Knowledge base "${baseId}" not found. Call kb_list to see the available bases.` }
    }
    const message = error instanceof Error ? error.message : String(error)
    logger.warn('KnowledgeService.getOrganizationTree failed', { baseId, error: message })
    return { error: message }
  }
}

/**
 * kb_list dispatch: list the user's bases, or — when a `baseId` is supplied — outline that one
 * base's structure. One tool with two modes (see KNOWLEDGE_LIST_DESCRIPTION); both cores share the
 * `{ error }` contract, so this only routes by the presence of `baseId`. Both callers (AI-SDK tool
 * and MCP bridge) omit the fields their mode does not use, so no sentinel translation happens here.
 */
export async function listOrOutlineKnowledge(
  input: KbListInput,
  allowedIds: readonly string[]
): Promise<KnowledgeListResultOrError> {
  if (input.baseId) {
    return readTree(input.baseId, { maxDepth: input.maxDepth ?? undefined }, allowedIds)
  }
  return listKnowledgeBases(input, allowedIds)
}

/** Longest a derived note title (its first line) may be before it is truncated. */
const NOTE_TITLE_MAX_CHARS = 80

/**
 * kb_manage input shape — the fields the chosen `action` does not use are simply absent.
 * `create` targets no existing base (it takes `name` instead of `baseId`); every other action
 * operates on `baseId`.
 */
type ManageKnowledgeInput = {
  baseId?: string
  action: 'add' | 'delete' | 'refresh' | 'create'
  name?: string
  items?: KbManageAddItem[]
  type?: 'file' | 'url' | 'note'
  path?: string
  url?: string
  content?: string
  title?: string
  groupId?: string
  conceptIds?: string[]
  sources?: readonly KbManageSynthesisSource[]
}

/** The add-source fields, shared verbatim by the single-source form (top level) and each `items` entry. */
type ManageAddSource = Pick<ManageKnowledgeInput, 'type' | 'path' | 'url' | 'content' | 'title' | 'groupId' | 'sources'>

/**
 * Apply a destructive knowledge-base change (add / delete / refresh / create). Like the
 * read cores it never throws: an out-of-scope base, a missing required field, an
 * unknown base, or a service error all return `{ error }` with a message the model
 * can act on. `allowedIds` scopes which bases are reachable (empty = all).
 *
 * `create` is deliberately NOT scoped to `allowedIds`: the scope ceiling governs which
 * *existing* bases an agent may reach, and a freshly created one is not in it. Every
 * create is user-approved like the other actions (kb_manage is a `required` tool), and
 * the caller decides what the new base grants — the Claude Code bridge elevates it into
 * the creating session's scope; the AI-SDK path leaves binding it to the user.
 *
 * The caller is responsible for gating the call behind user approval — this core
 * executes the mutation unconditionally once invoked.
 */
export async function manageKnowledge(
  input: ManageKnowledgeInput,
  allowedIds: readonly string[],
  approval?: SynthesisApprovalEvidence
): Promise<KnowledgeManageResultOrError> {
  try {
    const service = application.get('KnowledgeService')
    if (input.action === 'create') {
      const name = input.name?.trim()
      if (!name) {
        return { error: 'kb_manage create requires `name` — the display name of the new knowledge base.' }
      }
      const base = await service.createBase({ name })
      return { action: 'create', created: { baseId: base.id, name: base.name } }
    }
    if (!input.baseId) {
      return { error: `kb_manage ${input.action} requires \`baseId\` — a knowledge base id from kb_list.` }
    }
    if (allowedIds.length > 0 && !allowedIds.includes(input.baseId)) {
      logger.warn('kb_manage targeted a base outside the assistant scope', { baseId: input.baseId, allowedIds })
      return { error: `Knowledge base "${input.baseId}" is not available to this assistant.` }
    }
    switch (input.action) {
      case 'add': {
        if (input.items) {
          if (input.type || input.path || input.url || input.content || input.title || input.sources) {
            return {
              error:
                'kb_manage add accepts either `items` (batch) or the single-source form (`type` + its field) — not both in one call.'
            }
          }
          const built: ValidatedAddInput[] = []
          for (const [index, item] of input.items.entries()) {
            const result = buildAddInput({ ...item, groupId: item.groupId ?? input.groupId }, input.baseId, approval)
            if (!result.ok) return { error: `items[${index}]: ${result.error}` }
            built.push(result)
          }
          await service.addItems(
            input.baseId,
            built.map((entry) => entry.input)
          )
          return { action: 'add', added: built.map((entry) => entry.source) }
        }
        const built = buildAddInput(input, input.baseId, approval)
        if (!built.ok) return { error: built.error }
        await service.addItems(input.baseId, [built.input])
        return { action: 'add', added: [built.source] }
      }
      case 'delete': {
        const conceptIds = input.conceptIds ?? []
        if (conceptIds.length === 0) {
          return { error: 'kb_manage delete requires `conceptIds` — one or more Concept IDs to remove.' }
        }
        const { applied, notFound } = await service.deleteConcepts(input.baseId, conceptIds)
        return { action: 'delete', deleted: applied, notFound }
      }
      case 'refresh': {
        const conceptIds = input.conceptIds ?? []
        if (conceptIds.length === 0) {
          return { error: 'kb_manage refresh requires `conceptIds` — one or more Concept IDs to re-index.' }
        }
        const { applied, notFound } = await service.refreshConcepts(input.baseId, conceptIds)
        return { action: 'refresh', refreshed: applied, notFound }
      }
      default:
        return { error: 'kb_manage requires `action` to be "add", "delete", "refresh", or "create".' }
    }
  } catch (error) {
    if (isDataApiError(error) && error.code === ErrorCode.NOT_FOUND) {
      return { error: `Knowledge base "${input.baseId}" not found. Call kb_list to see the available bases.` }
    }
    const message = error instanceof Error ? error.message : String(error)
    logger.warn('KnowledgeService kb_manage operation failed', {
      baseId: input.baseId,
      action: input.action,
      error: message
    })
    return { error: message }
  }
}

export function knowledgeManageModelOutput(
  output: KnowledgeManageResultOrError
): { type: 'text'; value: string } | { type: 'json'; value: KbManageOutput } {
  if (!isObjectOutput(output)) {
    logger.warn('kb_manage output is not an object; rendering the unreadable-output note', { received: typeof output })
    return { type: 'text', value: KNOWLEDGE_UNREADABLE_OUTPUT_NOTE }
  }
  if (isConceptLookupError(output)) {
    return { type: 'text', value: output.error }
  }
  return { type: 'json', value: output }
}

/** Either a validated add input plus the source identifier to report, or a steer string for a missing/invalid field. */
type AddInputResult = { ok: true; input: KnowledgeAddItemInput; source: string } | { ok: false; error: string }

/** A validated add source — what batch `items` collection accumulates before one `addItems` call. */
type ValidatedAddInput = Extract<AddInputResult, { ok: true }>

/**
 * Turn one kb_manage add source (the single-source top-level fields, or one `items` entry)
 * into a validated {@link KnowledgeAddItemInput}. The per-type required field is checked first
 * (a clear steer when it is missing), then the assembled item is run through
 * {@link KnowledgeAddItemInputSchema} so an invalid value (e.g. a non-absolute file path) is
 * rejected before it reaches the filesystem boundary. `source` is the identifier reported
 * back as `added`.
 */
function buildAddInput(
  input: ManageAddSource,
  targetBaseId: string,
  approval?: SynthesisApprovalEvidence
): AddInputResult {
  switch (input.type) {
    case 'file': {
      if (!input.path) {
        return { ok: false, error: 'kb_manage add with type "file" requires `path` — an absolute local file path.' }
      }
      // Source is the user-facing identifier stored on the row. Reindex rebuilds
      // from this path; storing only the basename breaks every kb_manage refresh
      // call after PR #19829 made reindex re-acquire from the real source
      // (issue #19954).
      const source = input.path
      return validateAddInput({ type: 'file', groupId: input.groupId, data: { source, path: input.path } }, source)
    }
    case 'url': {
      if (!input.url) {
        return { ok: false, error: 'kb_manage add with type "url" requires `url`.' }
      }
      return validateAddInput(
        { type: 'url', groupId: input.groupId, data: { source: input.url, url: input.url } },
        input.url
      )
    }
    case 'note': {
      if (!input.content) {
        return { ok: false, error: 'kb_manage add with type "note" requires `content`.' }
      }
      // `sources` present => this is a synthesis file-back: resolve the concept references to
      // final §5.1 resource strings and stamp the §5.2 trust records at the approval moment
      // (the `human:owner` record only when the runtime proves the approval was a human act).
      let synthesis: KnowledgeSynthesisMeta | undefined
      if (input.sources !== undefined) {
        const built = buildSynthesisMeta(input.sources, targetBaseId, approval?.humanApproved === true)
        if (!built.ok) {
          return { ok: false, error: built.error }
        }
        synthesis = built.meta
      }
      const source = deriveNoteSource(input.content, input.title)
      return validateAddInput(
        {
          type: 'note',
          groupId: input.groupId,
          data: { source, content: input.content, ...(synthesis ? { synthesis } : {}) }
        },
        source
      )
    }
    default:
      return { ok: false, error: 'kb_manage add requires `type` to be "file", "url", or "note".' }
  }
}

/** §5.2 trust-record actors stamped on an approved synthesis file-back. */
const SYNTHESIS_GENERATED_BY = 'cherry-agent'
const SYNTHESIS_VERIFIED_BY = 'human:owner'

/**
 * Whether this execution can prove a human approved it. `humanApproved` must come from the
 * approval layer (chatGate consumed a user approval response for this exact call), never from
 * model input — `kb_manage` can be set to run automatically, and an automatic execution has no
 * human review to record (OKF gives `human:` a human-reviewed trust classification).
 */
export type SynthesisApprovalEvidence = { humanApproved: boolean }

/**
 * Turn kb_manage `sources` concept references into persisted {@link KnowledgeSynthesisMeta}.
 * Same-base entries become bundle-relative `/<concept id>`; a different `baseId` becomes the
 * cross-base `kb://<baseId>/<concept id>` form (kb:// is a Cherry-owned scheme — only Cherry
 * consumers resolve it). The id is carried verbatim: kb_search reports the exact material path,
 * and rewriting it (appending `.md`, or trimming) would merge distinct documents — `report.txt`
 * and `report.txt.md`, or ` report.pdf` and `report.pdf` — onto one provenance identity.
 */
function buildSynthesisMeta(
  refs: readonly KbManageSynthesisSource[],
  targetBaseId: string,
  humanApproved: boolean
): { ok: true; meta: KnowledgeSynthesisMeta } | { ok: false; error: string } {
  if (refs.length === 0) {
    return {
      ok: false,
      error:
        'kb_manage add with type "note" needs `sources` to list at least one contributing knowledge result — omit `sources` to store a plain note.'
    }
  }
  const entries: KnowledgeSynthesisSource[] = []
  for (const ref of refs) {
    // Never trimmed: a leading/trailing space is a legal POSIX filename character, so
    // ` report.pdf` is a distinct document. Whitespace-only ids steer as missing instead.
    const conceptId = ref.conceptId
    if (!conceptId?.trim()) {
      return {
        ok: false,
        error: 'kb_manage add `sources` entries each require `conceptId` — the exact id from a kb_search hit.'
      }
    }
    // The existing knowledge path rules (KnowledgeRelativePathSchema): a base-relative POSIX
    // path that stays inside the base. Canonical spelling is required on top — `docs/../a.md`
    // and `a//b.md` resolve onto other documents' identities. Directory imports legitimately
    // carry folders (`docs/a.md`), and `\` is an ordinary filename character under POSIX (a
    // Linux file named `a\b.txt` must round-trip), so it is accepted inside a segment.
    const segments = resolvePosixRelativeSegments(conceptId)
    if (
      !KnowledgeRelativePathSchema.safeParse(conceptId).success ||
      segments === null ||
      segments.join('/') !== conceptId
    ) {
      return {
        ok: false,
        error: `kb_manage add \`sources\` conceptId "${conceptId}" is not a base-relative document path — pass the id exactly as kb_search reports it (no "..", no leading "/", no empty segments).`
      }
    }
    const refBaseId = ref.baseId?.trim()
    if (refBaseId?.includes('/')) {
      return {
        ok: false,
        error: `kb_manage add \`sources\` baseId "${refBaseId}" must be a base id from kb_list — not a path.`
      }
    }
    const resource = !refBaseId || refBaseId === targetBaseId ? `/${conceptId}` : `kb://${refBaseId}/${conceptId}`
    const title = ref.title?.trim()
    entries.push(title ? { resource, title } : { resource })
  }
  const at = new Date().toISOString()
  return {
    ok: true,
    meta: {
      sources: entries,
      generated: { by: SYNTHESIS_GENERATED_BY, at },
      // Only a proven human approval earns the §5.2 human record; automatic executions persist
      // `generated` alone instead of fabricating a verification nobody performed.
      ...(humanApproved ? { verified: { by: SYNTHESIS_VERIFIED_BY, at } } : {})
    }
  }
}

function validateAddInput(candidate: unknown, source: string): AddInputResult {
  const parsed = KnowledgeAddItemInputSchema.safeParse(candidate)
  if (!parsed.success) {
    return {
      ok: false,
      error: `Invalid knowledge item to add: ${parsed.error.issues[0]?.message ?? 'validation failed'}`
    }
  }
  return { ok: true, input: parsed.data, source }
}

/** First non-empty, trimmed line of `content`, or undefined if every line is blank. */
function firstNonEmptyLine(content: string): string | undefined {
  return content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0)
}

/** A note's display source: the caller-supplied title, else its first non-empty line (truncated), else a placeholder. */
function deriveNoteSource(content: string, title?: string | null): string {
  const explicit = title?.trim()
  if (explicit) return explicit
  // Truncation here differs by role from deriveSampleSource's note branch (a stored id, plain-clipped;
  // vs a display sample, ellipsised), so only the first-non-empty-line extraction is shared.
  const firstLine = firstNonEmptyLine(content)
  if (!firstLine) return 'Untitled note'
  return firstLine.length > NOTE_TITLE_MAX_CHARS
    ? firstLine.slice(0, clampSurrogateBoundary(firstLine, NOTE_TITLE_MAX_CHARS))
    : firstLine
}

async function listKnowledgeBases(
  input: KbListInput,
  allowedIds: readonly string[]
): Promise<KnowledgeListResultOrError> {
  try {
    const knowledgeService = application.get('KnowledgeService')
    const page = knowledgeService.listBasesForDiscovery({
      limit: input.limit ?? KB_LIST_DEFAULT_LIMIT,
      ...(input.cursor ? { cursor: input.cursor } : {}),
      ...(input.query ? { query: input.query } : {}),
      ...(input.groupId ? { groupId: input.groupId } : {}),
      scope: toKnowledgeBaseDiscoveryScope(allowedIds)
    })

    // Build each base's summary with bounded concurrency (see KB_LIST_ROOT_ITEMS_CONCURRENCY).
    // `throwOnTimeout: true` keeps p-queue's add() return type as the value (not `T | void`), so the
    // ordered map stays typed; map preserves order and no task is given a timeout.
    const queue = new PQueue({ concurrency: KB_LIST_ROOT_ITEMS_CONCURRENCY })
    const items: KbListOutputItem[] = await Promise.all(
      page.items.map((base) => queue.add(() => buildOutputItem(base, knowledgeService), { throwOnTimeout: true }))
    )

    return {
      items,
      total: page.total,
      ...(page.nextCursor ? { nextCursor: page.nextCursor } : {})
    }
  } catch (error) {
    // `listBasesForDiscovery()` (or the service lookup) threw — surface a fixed note instead of leaking the raw
    // error string through the MCP catch-all, mirroring kb_search's all-bases-failed path.
    const message = error instanceof Error ? error.message : String(error)
    logger.warn('KnowledgeService.listBasesForDiscovery failed', { error: message })
    return { error: message }
  }
}

function toKnowledgeBaseDiscoveryScope(allowedIds: readonly string[]) {
  const [first, ...rest] = allowedIds
  return first === undefined
    ? { kind: 'unrestricted' as const }
    : { kind: 'restricted' as const, baseIds: [first, ...rest] as readonly [string, ...string[]] }
}

export function knowledgeListModelOutput(
  output: KnowledgeListResultOrError,
  input: { query?: string | null; groupId?: string | null; baseId?: string | null; cursor?: string | null }
): { type: 'text'; value: string } | { type: 'json'; value: KbListOutput | KbTreeOutput } {
  const outlineMode = input?.baseId != null

  if (!isObjectOutput(output)) {
    logger.warn('kb_list output is not an object; rendering the unreadable-output note', { received: typeof output })
    return { type: 'text', value: KNOWLEDGE_UNREADABLE_OUTPUT_NOTE }
  }

  if ('error' in output) {
    // Outline mode surfaces the specific error (out-of-scope / not-found / service); list mode hides
    // the raw listBasesForDiscovery() infra error behind a fixed note (mirrors kb_search's all-failed path).
    return { type: 'text', value: outlineMode ? output.error : KNOWLEDGE_LIST_ERROR_NOTE }
  }

  // `Array.isArray` rather than the key alone: a stored part can carry `items`/`nodes` without the
  // array (or neither), and a bare deref of the missing one is what crashed the whole conversation.
  if ('items' in output && Array.isArray(output.items)) {
    if (output.items.length === 0) {
      if (output.total > 0 || input?.cursor) {
        return {
          type: 'text',
          value:
            'This knowledge-base cursor is exhausted or stale. Call kb_list again without cursor, keeping the same query and groupId filters if they still apply.'
        }
      }
      const filtered = Boolean(input?.query) || Boolean(input?.groupId)
      return {
        type: 'text',
        value: filtered
          ? 'No knowledge bases match the filter. Retry with a broader query or omit groupId to see all available bases.'
          : 'No knowledge bases are available for this assistant. Inform the user that no knowledge base is configured rather than retrying.'
      }
    }
    return { type: 'json', value: output }
  }

  // Outline mode success: one base's tree.
  if ('nodes' in output && Array.isArray(output.nodes)) {
    if (output.nodes.length === 0) {
      return { type: 'text', value: `Knowledge base "${output.baseId}" has no items yet.` }
    }
    return { type: 'json', value: output }
  }

  logger.warn('kb_list output matches no known shape; rendering the unreadable-output note', {
    keys: Object.keys(output)
  })
  return { type: 'text', value: KNOWLEDGE_UNREADABLE_OUTPUT_NOTE }
}

function buildOutputItem(
  base: KnowledgeBase,
  knowledgeService: { listRootItems: (id: string) => KnowledgeItem[] }
): KbListOutputItem {
  let rootItems: KnowledgeItem[] = []
  let itemsUnavailable = false
  if (base.status === 'completed') {
    try {
      rootItems = knowledgeService.listRootItems(base.id)
    } catch (error) {
      // A completed base whose items could not be read right now (store busy / closed mid-flight).
      // Flag it in-band instead of returning itemCount:0 — a fabricated 0 with empty sampleSources is
      // indistinguishable from a genuinely empty base and would make the model tell the user the base
      // holds nothing (mirrors searchKnowledge's failure-vs-no-matches split).
      itemsUnavailable = true
      logger.warn('KnowledgeService.listRootItems failed', {
        baseId: base.id,
        error: error instanceof Error ? error.message : String(error)
      })
    }
  }

  const completedItems = rootItems.filter((item) => item.status === 'completed')
  const sampleSources = completedItems
    .slice(0, SAMPLE_LIMIT)
    .map(deriveSampleSource)
    .filter((source): source is string => source !== null)

  return {
    id: base.id,
    name: base.name,
    groupId: base.groupId,
    status: base.status,
    // On a read failure omit the (unknown) count and flag it; otherwise report the real count (a failed
    // base legitimately reports 0 — its status already warns the model not to trust the contents).
    ...(itemsUnavailable ? { itemsUnavailable: true } : { itemCount: rootItems.length }),
    sampleSources
  }
}

function deriveSampleSource(item: KnowledgeItem): string | null {
  switch (item.type) {
    case 'file': {
      const legacyFile = (item.data as { file?: { origin_name?: string; name?: string } }).file
      const value =
        legacyFile?.origin_name?.trim() ||
        legacyFile?.name?.trim() ||
        item.data.source.trim() ||
        item.data.relativePath.trim()
      return value ? value : null
    }
    case 'url':
      return item.data.url.trim() || null
    case 'directory':
      return item.data.source.trim() || null
    case 'note': {
      const firstLine = firstNonEmptyLine(item.data.content)
      if (!firstLine) return null
      return firstLine.length > NOTE_SNIPPET_MAX_CHARS
        ? `${firstLine.slice(0, clampSurrogateBoundary(firstLine, NOTE_SNIPPET_MAX_CHARS - 1))}…`
        : firstLine
    }
    default:
      return null
  }
}
