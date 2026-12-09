/** A transport failure identified at the host provider network boundary. */
export class ProviderTransportError extends Error {
  constructor(
    public readonly reason: 'network' | 'stream' | 'proxy',
    cause: Error
  ) {
    super(cause.message, { cause })
    this.name = 'ProviderTransportError'
  }
}
