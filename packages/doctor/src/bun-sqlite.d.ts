declare module 'bun:sqlite' {
  export interface BunStatement {
    all(...params: unknown[]): Record<string, unknown>[]
    get(...params: unknown[]): Record<string, unknown> | null
    run(...params: unknown[]): unknown
  }

  export interface BunDatabaseOptions {
    readonly?: boolean
    create?: boolean
    strict?: boolean
  }

  export class Database {
    constructor(filename?: string, options?: BunDatabaseOptions)
    query(sql: string): BunStatement
    prepare(sql: string): BunStatement
    run(sql: string, ...params: unknown[]): void
    exec(sql: string): void
    serialize(): Uint8Array
    close(): void
    transaction<T extends (...args: never[]) => unknown>(fn: T): T
  }
}
