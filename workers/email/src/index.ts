import type { EmailAddress, EmailMessageBuilder, Env, WorkerExecutionContext, WorkerExportedHandler } from "./types.ts"

const MAX_BODY_BYTES = 524_288
const BARE_ADDRESS = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/
const NAMED_ADDRESS = /^([^\r\n<>",;\\]{1,64})\s*<([^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+)>$/

const HEADERS = {
  "Cache-Control": "private, no-store",
  "Content-Type": "application/json; charset=utf-8",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: HEADERS })
}

async function constantTimeEqual(a: string, b: string): Promise<boolean> {
  const encoder = new TextEncoder()
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(a)),
    crypto.subtle.digest("SHA-256", encoder.encode(b)),
  ])
  const subtle = crypto.subtle as SubtleCrypto & {
    timingSafeEqual?: (left: ArrayBuffer, right: ArrayBuffer) => boolean
  }
  if (typeof subtle.timingSafeEqual === "function") {
    return subtle.timingSafeEqual(ha, hb)
  }
  const ua = new Uint8Array(ha)
  const ub = new Uint8Array(hb)
  let diff = 0
  for (let i = 0; i < 32; i++) diff |= ua[i]! ^ ub[i]!
  return diff === 0
}

async function readBoundedText(request: Request, limit = MAX_BODY_BYTES): Promise<string> {
  const declared = Number(request.headers.get("Content-Length") ?? "0")
  if (declared > limit) throw new RangeError("Payload too large")
  if (!request.body) return ""
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > limit) {
      await reader.cancel()
      throw new RangeError("Payload too large")
    }
    chunks.push(value)
  }
  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder().decode(merged)
}

function parseSender(raw: unknown): { sender: string | EmailAddress; email: string } {
  if (typeof raw === "string") {
    const trimmed = raw.trim()
    if (BARE_ADDRESS.test(trimmed)) return { sender: trimmed, email: trimmed }
    const named = NAMED_ADDRESS.exec(trimmed)
    if (named) {
      const name = named[1]!.trim()
      const email = named[2]!
      return { sender: name ? { email, name } : email, email }
    }
  } else if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const obj = raw as { email?: unknown; address?: unknown; name?: unknown }
    const emailRaw = typeof obj.email === "string" ? obj.email : typeof obj.address === "string" ? obj.address : ""
    const email = emailRaw.trim()
    const name = typeof obj.name === "string" ? obj.name.trim() : ""
    if (BARE_ADDRESS.test(email) && !/[\r\n<>",;\\]/.test(name) && name.length <= 64) {
      return { sender: name ? { email, name } : email, email }
    }
  }
  throw new Error("Invalid sender address.")
}

function parseRecipients(raw: unknown): string[] {
  const list = typeof raw === "string" ? [raw] : Array.isArray(raw) ? raw : []
  if (!list.length || list.length > 50) throw new Error("Provide 1 to 50 recipient addresses.")
  return list.map((entry) => {
    if (typeof entry !== "string" || !BARE_ADDRESS.test(entry.trim())) {
      throw new Error("Invalid recipient address.")
    }
    return entry.trim()
  })
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
}

function plainTextToHtml(text: string): string {
  return `<!doctype html><meta charset="utf-8"><div style="white-space:pre-wrap;font:15px/1.55 -apple-system,BlinkMacSystemFont,'Helvetica Neue',Arial,sans-serif">${escapeHtml(text)}</div>`
}

export default {
  async fetch(request: Request, env: Env, _ctx: WorkerExecutionContext): Promise<Response> {
    const secret = env.HOLMES_EMAIL_KEY?.trim() ?? ""
    if (secret.length < 16) {
      return json(
        { error: "Set HOLMES_EMAIL_KEY (at least 16 characters) before using the Holmes Email Worker." },
        503,
      )
    }

    const auth = request.headers.get("Authorization") ?? ""
    const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : ""
    if (!token || !(await constantTimeEqual(token, secret))) {
      return json({ error: "Unauthorized." }, 401)
    }

    const url = new URL(request.url)
    const method = request.method.toUpperCase()

    if (url.pathname === "/health" && method === "GET") {
      if (typeof env.EMAIL?.send !== "function") {
        return json({ error: "EMAIL send_email binding is not configured." }, 503)
      }
      return json({ ok: true, service: "cloudflare-email" })
    }

    if (url.pathname !== "/emails" || method !== "POST") {
      return json({ error: "Not found." }, 404)
    }

    if (typeof env.EMAIL?.send !== "function") {
      return json({ error: "EMAIL send_email binding is not configured." }, 503)
    }

    let payload: Record<string, unknown>
    try {
      const parsed = JSON.parse(await readBoundedText(request))
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return json({ error: "Invalid JSON payload." }, 400)
      }
      payload = parsed as Record<string, unknown>
    } catch (err) {
      if (err instanceof RangeError) return json({ error: "Payload too large." }, 413)
      return json({ error: "Invalid JSON payload." }, 400)
    }

    let senderInfo: { sender: string | EmailAddress; email: string }
    let recipients: string[]
    try {
      senderInfo = parseSender(payload.from)
      recipients = parseRecipients(payload.to)
    } catch (err) {
      return json({ error: err instanceof Error ? err.message : "Invalid address." }, 400)
    }

    const allowedFrom = env.ALLOWED_FROM?.trim().toLowerCase()
    if (allowedFrom && senderInfo.email.toLowerCase() !== allowedFrom) {
      return json({ error: "Sender address is not permitted by ALLOWED_FROM." }, 403)
    }
    const allowedTo = env.ALLOWED_TO?.trim().toLowerCase()
    if (allowedTo && recipients.some((r) => r.toLowerCase() !== allowedTo)) {
      return json({ error: "Recipient address is not permitted by ALLOWED_TO." }, 403)
    }

    const subject = typeof payload.subject === "string" ? payload.subject.trim() : ""
    if (!subject || subject.length > 256 || /[\r\n]/.test(subject)) {
      return json({ error: "Invalid subject." }, 400)
    }

    const text = typeof payload.text === "string" ? payload.text : ""
    if (!text.trim() || text.length > 400_000) {
      return json({ error: "Invalid email text." }, 400)
    }

    const rawReply = payload.reply_to ?? payload.replyTo
    let replyTo: string | undefined
    if (rawReply !== undefined && rawReply !== null && rawReply !== "") {
      if (typeof rawReply !== "string" || !BARE_ADDRESS.test(rawReply.trim())) {
        return json({ error: "Invalid reply_to address." }, 400)
      }
      replyTo = rawReply.trim()
    }

    try {
      const html = typeof payload.html === "string" && payload.html.trim() ? payload.html : plainTextToHtml(text)
      const message: EmailMessageBuilder = {
        from: senderInfo.sender,
        to: recipients.length === 1 ? recipients[0]! : recipients,
        subject,
        text,
        html,
        ...(replyTo ? { replyTo } : {}),
      }
      const result = await env.EMAIL.send(message)
      if (!result?.messageId) {
        return json({ error: "Email Sending did not return a messageId." }, 502)
      }
      return json({ id: result.messageId })
    } catch (error) {
      const code = error && typeof error === "object" && "code" in error ? String((error as { code?: unknown }).code) : ""
      if (code === "E_RECIPIENT_PLAN_RESTRICTED") {
        return json(
          {
            error:
              "Recipient is not a verified destination address on your Cloudflare account (Workers Free restriction).",
          },
          403,
        )
      }
      console.error(
        JSON.stringify({
          message: "holmes-email send failed",
          code,
          error: error instanceof Error ? error.message : "Unknown error",
        }),
      )
      return json({ error: "Email delivery failed." }, 502)
    }
  },
} satisfies WorkerExportedHandler<Env>
