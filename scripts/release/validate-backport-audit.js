const fs = require('node:fs')

const VALID_VERDICTS = new Set(['PASS', 'WARN', 'BLOCK'])
const VALID_PATCH_MODES = new Set(['clean', 'conflict-adapted', 'already-present', 'blocked', 'failed'])
const VALID_CATEGORIES = new Set([
  'drive-by-refactor',
  'undocumented-behavior-change',
  'unrelated-fix',
  'extra-feature',
  'conflict-drift',
  'widened-description'
])

const BACKPORT_AUDIT_SCHEMA = {
  type: 'object',
  properties: {
    verdict: { type: 'string', enum: ['PASS', 'WARN', 'BLOCK'] },
    statedScope: { type: 'string' },
    patchMode: {
      type: 'string',
      enum: ['clean', 'conflict-adapted', 'already-present', 'blocked', 'failed']
    },
    verified: { type: 'boolean' },
    outOfScopeItems: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          file: { type: 'string' },
          lines: { type: 'string' },
          category: {
            type: 'string',
            enum: [
              'drive-by-refactor',
              'undocumented-behavior-change',
              'unrelated-fix',
              'extra-feature',
              'conflict-drift',
              'widened-description'
            ]
          },
          evidence: { type: 'string' },
          whyUnexplained: { type: 'string' }
        },
        required: ['file', 'lines', 'category', 'evidence', 'whyUnexplained'],
        additionalProperties: false
      }
    },
    deviationsFromSource: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          file: { type: 'string' },
          summary: { type: 'string' }
        },
        required: ['file', 'summary'],
        additionalProperties: false
      }
    },
    prTitle: { type: 'string' },
    prSummary: { type: 'string' },
    verificationSummary: { type: 'string' }
  },
  required: [
    'verdict',
    'statedScope',
    'patchMode',
    'verified',
    'outOfScopeItems',
    'deviationsFromSource',
    'prTitle',
    'prSummary',
    'verificationSummary'
  ],
  additionalProperties: false
}

function validateBackportAudit(result, { scopeApproved = false } = {}) {
  if (!result || typeof result !== 'object') {
    throw new Error('Backport audit output must be a JSON object')
  }
  if (!VALID_VERDICTS.has(result.verdict)) {
    throw new Error(`Invalid audit verdict: ${result.verdict}`)
  }
  if (!VALID_PATCH_MODES.has(result.patchMode)) {
    throw new Error(`Invalid patchMode: ${result.patchMode}`)
  }
  if (typeof result.statedScope !== 'string' || !result.statedScope.trim()) {
    throw new Error('Backport audit must include a non-empty statedScope')
  }
  if (typeof result.verified !== 'boolean') {
    throw new Error('Backport audit must include boolean verified')
  }
  if (!Array.isArray(result.outOfScopeItems)) {
    throw new Error('outOfScopeItems must be an array')
  }
  for (const item of result.outOfScopeItems) {
    if (!item || typeof item !== 'object' || !VALID_CATEGORIES.has(item.category)) {
      throw new Error(`Invalid outOfScopeItems entry category: ${item?.category}`)
    }
    if (!item.file || !item.evidence || !item.whyUnexplained) {
      throw new Error('Each outOfScopeItems entry must include file, evidence, and whyUnexplained')
    }
  }
  if (!Array.isArray(result.deviationsFromSource)) {
    throw new Error('deviationsFromSource must be an array')
  }

  if (result.verdict === 'BLOCK' && result.outOfScopeItems.length === 0) {
    throw new Error('BLOCK verdict requires at least one outOfScopeItems entry')
  }

  if (result.patchMode === 'already-present') {
    return { action: 'already-present', openAsDraft: false, effectiveVerdict: result.verdict }
  }
  if (result.patchMode === 'failed') {
    return { action: 'fail', openAsDraft: false, effectiveVerdict: result.verdict }
  }
  if (result.verdict === 'BLOCK' && !scopeApproved) {
    return { action: 'block', openAsDraft: false, effectiveVerdict: 'BLOCK' }
  }
  if (result.patchMode === 'conflict-adapted' && !result.verified) {
    return { action: 'fail', openAsDraft: false, effectiveVerdict: result.verdict }
  }

  const effectiveVerdict = result.verdict === 'BLOCK' && scopeApproved ? 'WARN' : result.verdict
  const openAsDraft = result.patchMode === 'conflict-adapted' || effectiveVerdict === 'WARN'
  return {
    action: 'open',
    openAsDraft,
    effectiveVerdict
  }
}

function renderAuditSummary(result, guardrailWarnings = []) {
  const lines = [
    `### Out-of-Scope & Patch Audit`,
    '',
    `- **Verdict**: \`${result.verdict}\``,
    `- **Patch Mode**: \`${result.patchMode}\` (verified: \`${String(result.verified)}\`)`,
    `- **Stated Source Scope**: ${result.statedScope}`,
    `- **Verification**: ${result.verificationSummary || 'N/A'}`
  ]

  if (result.outOfScopeItems.length > 0) {
    lines.push('', '#### Out-of-Scope Findings')
    for (const item of result.outOfScopeItems) {
      lines.push(
        `- \`${item.file}:${item.lines || '?'}\` (**${item.category}**): ${item.evidence} — ${item.whyUnexplained}`
      )
    }
  }

  if (result.deviationsFromSource.length > 0) {
    lines.push('', '#### Deviations from Source PR')
    for (const deviation of result.deviationsFromSource) {
      lines.push(`- \`${deviation.file}\`: ${deviation.summary}`)
    }
  }

  if (guardrailWarnings.length > 0) {
    lines.push('', '#### Deterministic Guardrail Warnings')
    for (const warning of guardrailWarnings) {
      lines.push(`- ${warning}`)
    }
  }

  return lines.join('\n')
}

function renderBackportPrBody({
  audit,
  commitUrl,
  guardrailWarnings = [],
  releaseBranch,
  releaseState,
  sourcePrNumber,
  sourceUrl,
  targetLabel
}) {
  const summaryText =
    audit.prSummary?.trim() ||
    `The source pull request change set is applied to \`${releaseBranch}\` (${releaseState} state, ${targetLabel}).`

  return [
    '### What this PR does',
    '',
    'Before this PR:',
    '',
    `The fix from ${sourceUrl} exists on \`main\` but not on \`${releaseBranch}\`.`,
    '',
    'After this PR:',
    '',
    summaryText,
    '',
    'Fixes # N/A',
    '',
    renderAuditSummary(audit, guardrailWarnings),
    '',
    '### Why we need it and why it was done in this way',
    '',
    'The backport targets the active release line via a separate pull request so the release-specific diff, Out-of-Scope audit, and CI checks are reviewed before advancing the release branch.',
    '',
    `Links to places where the discussion took place: ${sourceUrl}`,
    '',
    '### Breaking changes',
    '',
    'None.',
    '',
    '### Special notes for your reviewer',
    '',
    `This pull request was prepared automatically from source PR #${sourcePrNumber}. Its commit is GitHub Verified and DCO-signed off: ${commitUrl}`,
    '',
    'Merge it only after its CI checks pass.',
    '',
    '### Checklist',
    '',
    '- [ ] Branch: This PR targets `main`',
    '- [x] PR: The PR description is expressive enough and will help future contributors',
    '- [x] Code: [Write code that humans can understand](https://en.wikiquote.org/wiki/Martin_Fowler#code-for-humans) and [Keep it simple](https://en.wikipedia.org/wiki/KISS_principle)',
    '- [ ] Refactor: You have [left the code cleaner than you found it (Boy Scout Rule)](https://learning.oreilly.com/library/view/97-things-every/9780596809515/ch08.html)',
    '- [x] Upgrade: Impact of this change on upgrade flows was considered and addressed if required',
    '- [ ] Documentation: A [user-guide update](https://cherryai.com/docs) was considered and is present (link) or not required.',
    '- [x] Self-review: I have reviewed my own code before requesting review from others',
    '',
    '### Release note',
    '',
    '```release-note',
    'NONE',
    '```',
    '',
    `<!-- release-backport-source-pr: ${sourcePrNumber} -->`
  ].join('\n')
}

function main() {
  const inputFlag = process.argv.indexOf('--input')
  const inputPath = inputFlag >= 0 ? process.argv[inputFlag + 1] : undefined
  const scopeApproved = process.argv.includes('--scope-approved')
  if (!inputPath) {
    if (process.argv.includes('--print-schema')) {
      process.stdout.write(JSON.stringify(BACKPORT_AUDIT_SCHEMA))
      return
    }
    throw new Error('Usage: validate-backport-audit.js --input <audit.json> [--scope-approved] | --print-schema')
  }

  const audit = JSON.parse(fs.readFileSync(inputPath, 'utf8'))
  const decision = validateBackportAudit(audit, { scopeApproved })
  process.stdout.write(`${JSON.stringify(decision)}\n`)
}

if (require.main === module) {
  try {
    main()
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}

module.exports = {
  BACKPORT_AUDIT_SCHEMA,
  renderAuditSummary,
  renderBackportPrBody,
  validateBackportAudit
}
