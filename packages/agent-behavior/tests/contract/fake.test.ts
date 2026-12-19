import { describe, it } from 'vitest'

import { harnessContract } from '../../src/contract/cases'
import { createFakeHarness } from '../../src/fake/fakeHarness'

// Catches the fake drifting from the shared harness contract.
describe('harness contract on the fake', () => {
  for (const contractCase of harnessContract)
    it(contractCase.name, () => contractCase.run(async (install) => createFakeHarness({ install })))
})
