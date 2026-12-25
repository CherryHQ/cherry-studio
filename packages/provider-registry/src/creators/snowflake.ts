import { defineCreator } from './types'

export default defineCreator({
  id: 'snowflake',
  name: 'Snowflake',
  kind: 'embedding',
  idPrefixes: ['arctic-embed'],
  models: [
    {
      id: 'arctic-embed-l',
      name: 'Arctic Embed L',
      capabilities: ['embedding'],
      inputModalities: ['text'],
      outputModalities: ['vector']
    }
  ]
})
