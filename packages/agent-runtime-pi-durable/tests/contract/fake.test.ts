import { describe, it } from 'vitest'

import { createFakeHarness } from '../fake/fakeHarness'
import { harnessContract } from './cases'

// Catches the fake drifting from the shared harness contract.
describe('harness contract on the fake', () => {
  for (const contractCase of harnessContract)
    it(contractCase.name, () => contractCase.run(async (install) => createFakeHarness({ install })))
})
