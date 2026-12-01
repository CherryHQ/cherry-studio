import { createContext } from 'react'

import type { Provider } from '@shared/data/types/provider'

export const MessageProvidersContext = createContext<ReadonlyMap<string, Provider> | null>(null)
