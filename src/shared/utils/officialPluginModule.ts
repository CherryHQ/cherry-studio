import * as z from 'zod'

export const officialPackageDigestSchema = z.string().regex(/^[a-f0-9]{128}$/)
