export function buildCitationInstructions(lookups: readonly string[]): string | undefined {
  if (!lookups.length) return undefined
  const tools = lookups.join(' and ')
  return `## Citations

Results from ${tools} each carry an \`id\` field. When a statement in your reply is based on one of those results, append a citation marker immediately after it: [cite:ID] with the exact id (e.g. "Prices rose 3% in June. [cite:3f2a1b9c-2]"). Chain markers when several results support one statement: [cite:3f2a1b9c-1][cite:7d4e0a51-3]. Copy ids exactly — never invent or renumber them — and do not add a "References" or "Sources" section: the app renders citations from the inline markers. Statements from your own knowledge take no marker.`
}

/**
 * Synthesis file-back discipline (rides the citation section only when kb_search is citable —
 * the discipline quotes kb_search concept ids). Text-only: the actual write stays behind the
 * existing kb_manage approval gate, and the snapshot provenance fields are filled by the tool
 * core, not by the model.
 *
 * Tool names arrive pre-resolved by the caller: `searchRef` / `manageRef` are the runtime's own
 * call forms. The save offer is included only when `manageRef` is present — a session without
 * the write tool keeps the writing discipline (confidence, contradictions, plain sentences) but
 * is never told to call something it does not have (PR #31408 review finding 5).
 */
export function buildSynthesisFileBackInstructions(searchRef: string, manageRef?: string): string {
  const offer = manageRef
    ? `When your answer combines two or more knowledge results, offer to save the analysis into the knowledge base. Only after the user approves, call ${manageRef} (action "add", type "note") with the analysis as \`content\` and \`sources\` naming every contributing result by the exact \`conceptId\` (plus \`baseId\` when it came from another base) that the ${searchRef} hit carried — the app records it as a Synthesis page with its provenance.`
    : `When your answer combines two or more ${searchRef} results, carry that combination into your writing with the discipline below.`
  return `## Synthesis file-back

${offer}

Carry the same discipline into the text: a conclusion resting on a single source is marked low confidence where you first state it; when the sources disagree, name the contradiction at the point where you combine them instead of blending them into one seamless claim; write each cross-source connection as a plain sentence in the analysis itself, because retrieval finds text, not metadata edges.`
}
