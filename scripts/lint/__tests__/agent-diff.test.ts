import { expect, it } from 'vitest'

import { lintSources } from './lint-fixture'

const renderer = 'src/renderer/'
const model = '@renderer/components/chat/messages/tools/model/agentTurnDiffModel'

it('blocks value imports that bypass the session index or worker lanes', () => {
  const cases = [
    ['no-direct-projection', "import { projectFileEdits as run } from '@renderer/services/agentDiff'; export { run }"],
    ['no-direct-projection', "export * from '../services/agentDiff/index.ts'"],
    ['no-direct-stats', "export { getEditLineStats as count } from '../utils/diffStats'"],
    [
      'single-session-index',
      `import { SessionChangeIndex as Store } from '${model}'; export const store = new Store()`
    ],
    ['no-session-rebuild', `export { buildAgentSessionTurnDiffModel } from '${model}'`],
    ['no-direct-parser', "export const load = () => import('./diff/diffParser')"],
    ['no-direct-parser', "export { parsePatchFiles } from '@pierre/diffs'"],
    ['no-direct-stats', "export const stats = require('@renderer/utils/diffStats')"],
    ['no-direct-projection', "import * as edits from '@renderer/services/agentDiff'; export { edits }"]
  ]
  const files = Object.fromEntries(cases.map(([, source], i) => [renderer + 'components/Case' + i + '.ts', source]))
  const { diagnostics } = lintSources(files)
  for (const [i, [rule]] of cases.entries()) {
    expect(
      diagnostics.some((d) => d.filename === Object.keys(files)[i] && d.code.includes(rule) && d.severity === 'error'),
      rule
    ).toBe(true)
  }
})

it('allows the owning modules, type references and test helpers', () => {
  const { diagnostics } = lintSources({
    [renderer + 'components/chat/messages/tools/model/useSessionChanges.ts']:
      `import { SessionChangeIndex } from '${model}'; export const index = new SessionChangeIndex()`,
    [renderer + 'components/chat/messages/tools/model/agentTurnDiffModel.ts']:
      "import { projectFileEdits } from '@renderer/services/agentDiff'; export const read = () => projectFileEdits()",
    [renderer + 'hooks/agent/useToolChanges.ts']:
      "import { projectFileEdits } from '@renderer/services/agentDiff'; export const read = () => projectFileEdits()",
    [renderer + 'workers/agentDiff.worker.ts']:
      "import { getEditLineStats } from '../utils/diffStats'; export const run = () => getEditLineStats()",
    [renderer + 'components/diff/diffParser.worker.ts']:
      "import { buildFileDiffItems } from './diffParser'; export const run = () => buildFileDiffItems()",
    [renderer + 'components/diff/diffParser.ts']:
      "import * as Pierre from '@pierre/diffs'; export const parse = () => Pierre.parsePatchFiles()",
    [renderer + 'components/View.ts']:
      `import { type SessionChangeIndex, TURN_SCOPE_PREFIX } from '${model}'; export type Owner = SessionChangeIndex; export const prefix = TURN_SCOPE_PREFIX`,
    [renderer + 'components/View.test.ts']: `export { buildAgentSessionTurnDiffModel } from '${model}'`,
    [renderer + 'components/Other.ts']: "export { projectFileEdits } from './other'"
  })
  expect(diagnostics.filter((d) => d.code.includes('agent-diff'))).toEqual([])
})
