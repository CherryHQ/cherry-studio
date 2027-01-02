import useSWR from 'swr'

import { ipcApi, useIpcOn } from '@renderer/ipc'

const GET_STATE = 'ai.interpretation.spoken.get_state'

/** Which translation is being read aloud, and why none is. */
export function useSpokenState() {
  const { data, mutate } = useSWR(GET_STATE, () => ipcApi.request(GET_STATE))
  useIpcOn('ai.interpretation.spoken.state_changed', (state) => void mutate(state, { revalidate: false }))
  return data
}
