export class RedactionBlockedError extends Error {
  constructor(message = 'Request blocked by privacy redaction (fail-closed mode)') {
    super(message)
    this.name = 'RedactionBlockedError'
  }
}
