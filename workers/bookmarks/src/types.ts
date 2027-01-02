export interface D1Result<T = Record<string, unknown>> {
  results: T[]
  success: boolean
  meta?: { changes?: number }
}

export interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement
  all<T = Record<string, unknown>>(): Promise<D1Result<T>>
  first<T = Record<string, unknown>>(colName?: string): Promise<T | null>
  run(): Promise<D1Result>
}

export interface D1Database {
  prepare(query: string): D1PreparedStatement
  batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]>
  exec(query: string): Promise<{ count: number; duration: number }>
}

export interface WorkerExecutionContext {
  waitUntil(promise: Promise<unknown>): void
  passThroughOnException(): void
}

export interface WorkerExportedHandler<E = unknown> {
  fetch(request: Request, env: E, ctx: WorkerExecutionContext): Response | Promise<Response>
}

export interface RateLimit {
  limit(options: { key: string }): Promise<{ success: boolean }>
}

export interface Env {
  DB: D1Database
  HOLMES_LIBRARY_KEY?: string
  HOLMES_LIBRARY_TITLE?: string
  LOGIN_LIMIT?: RateLimit
  API_LIMIT?: RateLimit
}
