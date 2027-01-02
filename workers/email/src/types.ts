export interface EmailAddress {
  email: string
  name: string
}

export interface EmailMessageBuilder {
  to?: string | EmailAddress | (string | EmailAddress)[]
  cc?: string | EmailAddress | (string | EmailAddress)[]
  bcc?: string | EmailAddress | (string | EmailAddress)[]
  from: string | EmailAddress
  subject: string
  html?: string
  text?: string
  replyTo?: string | EmailAddress
  headers?: { [key: string]: string }
}

export interface EmailSendResult {
  messageId: string
}

export interface SendEmail {
  send(message: EmailMessageBuilder): Promise<EmailSendResult>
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
  EMAIL: SendEmail
  HOLMES_EMAIL_KEY?: string
  ALLOWED_FROM?: string
  ALLOWED_TO?: string
  KEY_LIMIT?: RateLimit
  SEND_LIMIT?: RateLimit
}
