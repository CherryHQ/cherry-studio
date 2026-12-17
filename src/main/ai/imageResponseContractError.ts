/** The provider completed the request, but the direct image result could not be used. */
export class ImageResponseContractError extends Error {
  override readonly name = 'ImageResponseContractError'
  readonly statusCode?: number

  constructor(message: string, statusCode?: number) {
    super(message)
    if (statusCode !== undefined) this.statusCode = statusCode
  }
}

export function isImageResponseContractError(error: unknown): error is ImageResponseContractError {
  return error instanceof ImageResponseContractError
}
