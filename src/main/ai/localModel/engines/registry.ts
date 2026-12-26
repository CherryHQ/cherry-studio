import { camelCase } from 'es-toolkit/string'

import type { LocalModelRelease } from '@cherrystudio/provider-registry'

import type { EngineDefinition } from './types'

// Each adapter registers its request here through declaration merging.
export interface RequestByEngine {}

type Definitions = { [K in LocalModelRelease['engine']]: EngineDefinition<RequestByEngine[K]> }
const adapters = import.meta.glob<Definitions[keyof Definitions]>('./*/adapter.ts', { eager: true, import: 'default' })

export const engineDefinitions = Object.fromEntries(
  Object.entries(adapters).map(([path, adapter]) => {
    if (path !== `./${camelCase(adapter.id)}/adapter.ts`)
      throw new Error(`Unexpected adapter path for ${adapter.id}: ${path}`)
    return [adapter.id, adapter]
  })
) as Definitions
