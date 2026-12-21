import { childCases } from './childCases'
import { durabilityCases } from './durabilityCases'
import type { ContractCase } from './harness'
import { inboundCases } from './inboundCases'
import { ledgerCases } from './ledgerCases'
import { turnCases } from './turnCases'

/** Both the fake and Pi Durable run every case. */
export const harnessContract: readonly ContractCase[] = [
  ...ledgerCases,
  ...turnCases,
  ...childCases,
  ...durabilityCases,
  ...inboundCases
]
