import type { ContractProcedure, Schema } from '@orpc/contract'

import type { VersionControlOperations } from '@cherrystudio/protocol/domain/version-control'

type Procedure<T> = T extends { input: infer I; output: infer O }
  ? ContractProcedure<Schema<I, I>, Schema<O, O>, Record<never, never>, Record<never, never>>
  : never

export type VersionControlContract = {
  [Group in keyof VersionControlOperations]: {
    [Method in keyof VersionControlOperations[Group]]: Procedure<VersionControlOperations[Group][Method]>
  }
}
