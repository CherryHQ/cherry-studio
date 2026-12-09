export async function normalizePerplexityResponsesResponse(response: Response): Promise<Response> {
  const contentType = response.headers.get('content-type')?.toLowerCase()
  if (!response.ok || !contentType?.includes('application/json')) return response

  let payload: { output?: { type?: string }[] } | null
  try {
    payload = await response.clone().json()
  } catch {
    return response
  }
  if (!payload || typeof payload !== 'object' || !Array.isArray(payload.output)) return response

  const output = payload.output.filter((item) => item?.type !== 'search_results')
  if (output.length === payload.output.length) return response

  const headers = new Headers(response.headers)
  headers.delete('content-encoding')
  headers.delete('content-length')
  return new Response(JSON.stringify({ ...payload, output }), {
    status: response.status,
    statusText: response.statusText,
    headers
  })
}
