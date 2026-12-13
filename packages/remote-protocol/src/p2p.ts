import * as z from 'zod'

import { remoteFailureSchema } from './errors'

const encoder = new TextEncoder()
const wireText = (limit: number) =>
  z
    .string()
    .min(1)
    .max(limit)
    .refine((text) => encoder.encode(JSON.stringify(text)).length <= limit)
const association = z.uuid()
const description = wireText(32 * 1024).refine((sdp) => {
  const lines = sdp.split(/\r?\n/)
  const media = lines.filter((line) => line.startsWith('m='))
  return (
    media.length === 1 &&
    media[0].startsWith('m=application ') &&
    !lines.some((line) => /^a=(?:candidate:|end-of-candidates)/.test(line))
  )
})
const candidate = z.strictObject({
  candidate: wireText(2048).refine((value) => /^candidate:[^\r\n]+ typ (?:host|srflx|prflx)(?: |$)/.test(value)),
  sdpMid: z.string().max(32),
  sdpMLineIndex: z.literal(0)
})
const candidates = z.array(candidate.nullable()).max(8)
export type P2pIceCandidate = z.infer<typeof candidate>

export const p2pMethods = {
  'p2p.offer': {
    params: z.strictObject({ sdp: description }),
    result: z.strictObject({ association, sdp: description }),
    errors: remoteFailureSchema
  },
  'p2p.exchange': {
    params: z.strictObject({ association, candidates }),
    result: z.strictObject({ candidates }),
    errors: remoteFailureSchema
  },
  'p2p.commit': {
    params: z.strictObject({ association }),
    result: z.strictObject({ association }),
    errors: remoteFailureSchema
  }
}
