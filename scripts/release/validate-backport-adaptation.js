const fs = require('node:fs')

const VALID_PATCH_MODES = new Set(['conflict-adapted', 'failed'])

const BACKPORT_ADAPTATION_SCHEMA = {
  type: 'object',
  properties: {
    patchMode: {
      type: 'string',
      enum: ['conflict-adapted', 'failed']
    },
    verified: { type: 'boolean' },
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
    prSummary: { type: 'string' },
    verificationSummary: { type: 'string' }
  },
  required: ['patchMode', 'verified', 'deviationsFromSource', 'prSummary', 'verificationSummary'],
  additionalProperties: false
}

function validateBackportAdaptation(result) {
  if (!result || typeof result !== 'object') {
    throw new Error('Backport adaptation output must be a JSON object')
  }
  if (!VALID_PATCH_MODES.has(result.patchMode)) {
    throw new Error(`Invalid patchMode: ${result.patchMode}`)
  }
  if (typeof result.verified !== 'boolean') {
    throw new Error('Backport adaptation must include boolean verified')
  }
  if (!Array.isArray(result.deviationsFromSource)) {
    throw new Error('deviationsFromSource must be an array')
  }
  for (const deviation of result.deviationsFromSource) {
    if (!deviation || typeof deviation !== 'object' || !deviation.file || !deviation.summary) {
      throw new Error('Each deviationsFromSource entry must include file and summary')
    }
  }
  if (typeof result.prSummary !== 'string' || typeof result.verificationSummary !== 'string') {
    throw new Error('Backport adaptation must include string prSummary and verificationSummary')
  }

  if (result.patchMode === 'conflict-adapted' && result.verified === true) {
    return { action: 'open', openAsDraft: true }
  }
  return { action: 'fail', openAsDraft: false }
}

function renderAdaptationSummary(
  { patchMode = 'clean', deviationsFromSource = [], verificationSummary = '' },
  guardrailWarnings = []
) {
  const lines = [
    '### Backport Patch Summary',
    '',
    `- **Patch Mode**: \`${patchMode}\``,
    `- **Verification**: ${verificationSummary || 'Deterministic git apply --3way succeeded.'}`,
    '- **Semantic Out-of-Scope Audit**: Evaluated during PR Review (`/gh-pr-review`).'
  ]

  if (deviationsFromSource.length > 0) {
    lines.push('', '#### Deviations from Source PR')
    for (const deviation of deviationsFromSource) {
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
  commitUrl,
  deviationsFromSource = [],
  guardrailWarnings = [],
  patchMode = 'clean',
  prSummary = '',
  releaseBranch,
  releaseState,
  sourcePrNumber,
  sourceUrl,
  targetLabel,
  verificationSummary = ''
}) {
  const summaryText =
    prSummary.trim() ||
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
    renderAdaptationSummary({ patchMode, deviationsFromSource, verificationSummary }, guardrailWarnings),
    '',
    '### Why we need it and why it was done in this way',
    '',
    'The backport targets the active release line via a separate pull request so the release-specific diff, CI guardrails, and PR review run before advancing the release branch.',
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
    'Merge it only after its CI checks and Out-of-Scope review pass.',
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
  if (process.argv.includes('--print-schema')) {
    process.stdout.write(JSON.stringify(BACKPORT_ADAPTATION_SCHEMA))
    return
  }

  const inputFlag = process.argv.indexOf('--input')
  const inputPath = inputFlag >= 0 ? process.argv[inputFlag + 1] : undefined
  if (!inputPath) {
    throw new Error('Usage: validate-backport-adaptation.js --input <adaptation.json> | --print-schema')
  }

  const result = JSON.parse(fs.readFileSync(inputPath, 'utf8'))
  const decision = validateBackportAdaptation(result)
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
  BACKPORT_ADAPTATION_SCHEMA,
  renderAdaptationSummary,
  renderBackportPrBody,
  validateBackportAdaptation
}
